import { readFileSync } from "node:fs";
import { superviseApi } from "./dev-api.mjs";
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";
import PDFDocument from "pdfkit";
import { buffer } from "node:stream/consumers";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";

const project = "lfverify" + randomBytes(5).toString("hex");
const args = [
  "compose",
  "-p",
  project,
  "-f",
  "docker/docker-compose.dev.yml",
  "-f",
  "docker/docker-compose.verify.yml",
];
const docker = (...cmd) =>
  execFileSync("docker", [...args, ...cmd], {
    encoding: "utf8",
    timeout: 180000,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const address = (name, port) => docker("port", name, String(port));
// Docker can assign a different ephemeral host port after a container restart.
const ports = [createServer(), createServer()];
for (const server of ports) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}
process.env.LF_CACHE_PORT = String(ports[0].address().port);
process.env.LF_QUEUE_PORT = String(ports[1].address().port);
await Promise.all(ports.map((s) => new Promise((resolve) => s.close(resolve))));
const doc = new PDFDocument();
const pdf = buffer(doc);
doc.text("Study material for a test course").end();
let browser, server, worker, stopApi, p;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const child = (args) =>
  spawn(process.execPath, args, { windowsHide: true, stdio: "ignore" });
const port = async () => {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const n = s.address().port;
  await new Promise((r) => s.close(r));
  return n;
};
Object.assign(process.env, {
  PORT: String(await port()),
  HOST: "127.0.0.1",
  WORKER_METRICS_PORT: String(await port()),
});

try {
  docker(
    "up",
    "-d",
    "--wait",
    "postgres",
    "redis-cache",
    "redis-queue",
    "minio",
    "mailpit",
  );
  docker("run", "--rm", "--no-deps", "minio-init");
  const s3 = "http://" + address("minio", 9000);
  Object.assign(process.env, {
    S3_ENDPOINT: s3,
    S3_PUBLIC_ENDPOINT: s3,
    S3_REGION: "us-east-1",
    S3_ACCESS_KEY: "minioadmin",
    S3_SECRET_KEY: "minioadmin",
    S3_BUCKET: "lms-private-dev",
    S3_FORCE_PATH_STYLE: "true",
  });
  const host = address("postgres", 5432),
    inbox = "http://" + address("mailpit", 8025);
  Object.assign(process.env, {
    SMTP_PORT: address("mailpit", 1025).split(":").at(-1),
    SMTP_HOST: "127.0.0.1",
    NODE_ENV: "development",
    LOG_LEVEL: "error",
    FRONTEND_ORIGIN: "http://localhost:3000",
    DATABASE_URL:
      "postgresql://app_runtime:app_runtime_dev_pw@" + host + "/lms_dev",
    WORKER_DATABASE_URL:
      "postgresql://app_worker:app_worker_dev_pw@" + host + "/lms_dev",
    DIRECT_URL: "postgresql://postgres:postgres@" + host + "/lms_dev",
    REDIS_CACHE_URL: "redis://" + address("redis-cache", 6379),
    REDIS_QUEUE_URL: "redis://" + address("redis-queue", 6379),
    JWT_ACCESS_SECRET: randomBytes(32).toString("hex"),
    JWT_REFRESH_SECRET: randomBytes(32).toString("hex"),
    OUTBOX_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  });
  const node = (...args) =>
    execFileSync(process.execPath, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
  node("node_modules/prisma/build/index.js", "migrate", "deploy");
  const pw = node("--import", "tsx", "prisma/seed.ts")
    .trim()
    .split(/\s+/)
    .at(-1);
  assert(pw.length >= 8);
  stopApi = superviseApi({
    watchFiles: false,
    stdio: "ignore",
    onStart: (child) => {
      server = child;
    },
  });
  worker = child(["--import", "tsx", "src/workers/index.ts"]);
  const api = "http://127.0.0.1:" + process.env.PORT;
  for (let i = 0; i < 200; i++) {
    if (
      await fetch(api + "/ready")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await wait(300);
  }
  assert((await fetch(api + "/ready")).ok);
  console.log("isolated API ready");
  // Exercise every documented operation, including rarely used edit and delete routes.
  const { paths: apiPaths } = await (await fetch(api + "/docs/json")).json();
  let checked = 0;
  for (const [path, operations] of Object.entries(apiPaths)) {
    for (const verb of Object.keys(operations)) {
      if (!["get", "head", "post", "patch", "delete", "put"].includes(verb))
        continue;
      const method = verb.toUpperCase();
      const response = await fetch(
        api + path.replace(/\{[^}]+\}/g, () => crypto.randomUUID()),
        {
          method: "OPTIONS",
          headers: {
            Origin: process.env.FRONTEND_ORIGIN,
            "Access-Control-Request-Method": method,
            "Access-Control-Request-Headers":
              "authorization,content-type,idempotency-key",
          },
        },
      );
      assert.equal(response.status, 204);
      assert.equal(
        response.headers.get("Access-Control-Allow-Origin"),
        process.env.FRONTEND_ORIGIN,
      );
      assert.equal(
        response.headers.get("Access-Control-Allow-Credentials"),
        "true",
      );
      assert(
        response.headers
          .get("Access-Control-Allow-Methods")
          ?.split(/,\s*/)
          .includes(method),
        method + " " + path,
      );
      checked++;
    }
  }
  assert(checked > 0);
  console.log("PASS browser preflight for", checked, "API operations");
  browser = await chromium.launch({ channel: "chrome" });
  const origin = "http://localhost:3000";
  const errors = [];
  async function openRole() {
    const p = await browser.newPage();
    p.setDefaultTimeout(45000);

    // Use the disposable API port. Leave preflights, cookies and responses to Chrome.
    await p.addInitScript((port) => {
      const request = window.fetch.bind(window);
      window.fetch = (url, options) =>
        request(
          typeof url === "string"
            ? url.replace(
                /^http:\/\/localhost:4000\//,
                "http://localhost:" + port + "/",
              )
            : url,
          options,
        );
    }, process.env.PORT);

    p.on("pageerror", (e) => errors.push(e.message));
    return p;
  }
  const owner = await openRole();
  p = owner;
  const goto = (path) => p.goto(origin + path);
  const field = (n, v) => p.locator('[name="' + n + '"]').fill(v);
  const btn = (name) =>
    p.getByRole("button", { name, exact: true }).first().click();
  const link = (name) =>
    p.getByRole("link", { name, exact: true }).first().click();
  const see = (s) => p.getByText(s, { exact: false }).first().waitFor();
  const login = async (email, pass) => {
    await field("email", email);
    await field("password", pass);
    await btn("Sign in");
  };
  const admin = JSON.parse(
    readFileSync("prisma/seed.ts", "utf8").match(/const email = (".*?");/)[1],
  );
  await goto("/");
  await login(admin, pw);
  await see("New organization");
  await p.reload();
  await see("New organization");
  assert(
    !(await p.evaluate(() =>
      JSON.stringify(sessionStorage).includes("accessToken"),
    )),
  );
  console.log("PASS direct password-only super admin login and refresh");
  await link("New organization");
  await field("name", "Fixture Business");
  await field("slug", "fixture");
  await field("email", "manager@fixture.test");
  await field("domains", "fixture.test");
  await btn("Create and invite");
  await see("Course completion");

  async function mail(path, email) {
    for (let i = 0; i < 32; i++) {
      const list = await (await fetch(inbox + "/api/v1/messages")).json();
      for (const m of list.messages || []) {
        if (m.To[0].Address !== email) continue;
        const msg = await (
          await fetch(inbox + "/api/v1/message/" + m.ID)
        ).json();
        const token =
          msg.Text.split(path + "?token=")[1]?.match(/^[\w-]+/)?.[0] ||
          msg.HTML.split(path + "?token=")[1]?.match(/^[\w-]+/)?.[0];
        if (token) {
          await goto("/" + path + "?token=" + token);
          return;
        }
      }
      await wait(500);
    }
    throw Error("No email for " + path);
  }

  await link("Teams");
  await btn("Structure");
  await btn("New department");
  await field("name", "Design");
  await btn("Create department");
  await btn("Add team");
  await field("name", "Product");
  await btn("Create team");
  await see("Product");
  await link("CSV imports");
  await p.locator("input[type=file]").setInputFiles({
    name: "members.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "email,department,team\nmember@fixture.test,design,Product\nmissing@fixture.test,design,Engineering\n",
    ),
  });
  await btn("Start import");
  await see("1 invited");
  await see("Team not found");
  console.log("PASS create groups and mixed CSV");
  await link("Courses");
  await link("New course");
  await field("title", "Course fixture");
  await field("description", "The course description for testing.");
  await btn("Create course");
  await see("Add lessons");

  p.on("response", (r) => {
    if (r.request().method() === "PUT") console.log("Storage PUT", r.status());
  });
  const paths = process.argv.slice(2);
  assert(
    paths.length === 0 || paths.length === 3,
    "Supply three local MP4 paths, or none to use the sample lesson",
  );
  await p.locator("[type=file]").setInputFiles(
    paths.length
      ? paths
      : [1, 2, 3].map((i) => ({
          name: "Fixture " + i + ".mp4",
          mimeType: "video/mp4",
          buffer: readFileSync("../frontend/public/lesson.mp4"),
        })),
  );
  await field("lesson0", "Second required video");
  await field("lesson1", "First required video");
  await btn("Move down");
  await p.getByRole("checkbox").last().uncheck();
  let failOnce = true;
  await p.route("**/staging/videos/**", async (route) => {
    if (failOnce && route.request().method() === "PUT") {
      failOnce = false;
      return route.abort("failed");
    }
    return route.continue();
  });
  await btn("Upload videos");
  await btn("Retry upload");
  await btn("Attach lessons");
  console.log("PASS storage failure retry");
  await btn("Confirm");
  await see("3 attached lessons");
  await p.reload();
  await see("Optional");
  assert(
    (await p.locator("tbody tr").first().innerText()).includes(
      "First required video",
    ),
  );
  console.log("PASS signed upload order optional reload");

  await link("Course details");
  await btn("Edit course details");
  await field("title", "Revised course");
  await btn("Save details");
  await see("Revised course");
  await link("Version 1");
  await btn("Edit playlist");
  await field("module0", "Foundations");
  await p.locator("dialog").getByText("Remove from draft").last().click();
  await btn("Save playlist");
  await see("Foundations");
  await link("Create assessment");
  await field("q0", "Which color is grass?");
  await field("option0-0", "Red");
  await field("option0-1", "Red");
  await see("Use different text");
  assert(await p.getByText("Save draft", { exact: true }).isDisabled());
  await field("option0-1", "Green");
  await p.getByLabel("Correct option 2").check();
  await field("points0", "3");
  await field("explanation0", "Grass contains chlorophyll.");
  await btn("Save to bank");
  await see("Bank revision 1");
  await field("q0", "Choose green");
  await btn("Save new revision");
  await see("Bank revision 2");
  await btn("Save draft");
  await see("Draft saved");
  await btn("Publish assessment");
  await btn("Confirm");
  await see("PUBLISHED");
  await link("Course version");
  console.log(
    "PASS metadata, draft removal, module, bank revisions and assessment",
  );
  async function add(name, kind) {
    await btn("Add material");
    await p.locator("dialog input[name=title]").fill(name);
    await p.locator("dialog select[name=kind]").selectOption(kind);
    if (kind === "READING") await field("content", "Read this introduction");
    if (kind === "PRACTICE")
      await p.getByRole("button", { name: "Use question" }).last().click();
    if (kind === "PDF")
      await p.locator("dialog input[type=file]").setInputFiles({
        name: "notes.pdf",
        mimeType: "application/pdf",
        buffer: await pdf,
      });
    await btn("Save material");
    await p.locator("dialog").waitFor({ state: "hidden" });
    await see(name);
  }
  await add("Background notes", "READING");
  await add("Practice check", "PRACTICE");
  await add("Guide document", "PDF");
  console.log("PASS reading, practice and document creation");
  for (const title of [
    "Background notes",
    "Guide document",
    "Practice check",
  ]) {
    const row = p.locator("tr").filter({ hasText: title });
    await row.getByText("Remove material").click();
    await btn("Confirm");
    await row.waitFor({ state: "hidden" });
  }
  await p.reload();
  await see("Add material");
  assert.equal(await p.getByText("Remove material").count(), 0);
  console.log("PASS material removal");
  await add("Course introduction", "READING");
  await btn("Publish course");
  await btn("Confirm");
  await see("read-only");
  await link("Manage licenses");
  const licenseRow = p.locator("tr").filter({ hasText: "Fixture Business" });
  await licenseRow.getByText("Grant access").click();
  await licenseRow.getByText("Revoke access").click();
  await btn("Confirm");
  await licenseRow.getByText("Grant access").click();
  await licenseRow.getByText("Revoke access").waitFor();
  await goto("/platform/plans");
  await see("Organization plans");
  await p
    .locator("tr")
    .filter({ hasText: "Fixture Business" })
    .getByText("Manage plan")
    .click();
  await field("plan", "Pilot Plus");
  await field("seats", "50");
  await field("renew", "2098-03-01T09:00");
  await btn("Save plan");
  await see("Pilot Plus");
  await btn("Edit expiry");
  await field("expires", "2099-05-01T09:30");
  await btn("Save license");
  await see("2099");
  await link("Users");
  await see("Platform users");
  await see("Protected");
  await link("Security");
  await see("This session");
  await link("Operations");
  await see("Video storage");
  await field("message", "Scheduled service review");
  await field("starts", "2098-04-01T12:00");
  await field("ends", "2098-04-01T13:00");
  await btn("Schedule maintenance");
  await see("Maintenance scheduled.");
  await btn("Cancel window");
  await btn("Confirm");
  await see("Window cancelled.");
  await link("Audit log");
  await see("MAINTENANCE_CANCELLED");
  await see("PLAN_UPDATED");
  console.log(
    "PASS plan and seat change, license expiry, users, session, operations, maintenance, audit",
  );
  await goto("/platform");
  await see("New organization");
  const employee = await openRole();
  p = employee;
  async function join(email, name) {
    await mail("accept-invite", email);
    await field("name", name);
    await field("password", pw);
    await field("confirm", pw);
    await btn("Accept invitation");
  }
  await join("member@fixture.test", "Test Employee");
  await see("My learning");
  await link("Explore courses");
  await btn("Bookmark course");
  await see("Remove bookmark");
  await btn("Request enrollment");
  await see("Awaiting Client Admin approval");
  const manager = await openRole();
  p = manager;
  await join("manager@fixture.test", "Test Manager");
  await see("Course completion");
  await link("Enrollment requests");
  await see("Test Employee");
  await btn("Approve");
  await see("No pending requests.");
  console.log("PASS catalog bookmark, request and client approval");
  await link("Teams");
  const member = p.locator("tr").filter({ hasText: "member@fixture.test" });
  await member.getByText("Edit membership").click();
  await btn("Find manager");
  await p
    .locator("dialog button")
    .filter({ hasText: "manager@fixture.test" })
    .click();
  await btn("Save membership");
  await p.locator("dialog").waitFor({ state: "hidden" });
  await p.reload();
  await member.getByText("Test Manager", { exact: false }).first().waitFor();
  console.log("PASS membership saved");
  await link("Learning paths");
  await p.locator("select[name=course]").selectOption({ index: 1 });
  await p.locator("select[name=employee]").selectOption({ index: 1 });
  await field("pathTitle", "Safety series");
  await btn("Assign training");
  await see("Path assigned.");
  await link("Calendar");
  await field("title", "Weekly meeting");
  await field("location", "Room Seven");
  await field("local", "2099-01-02T15:30");
  await p.locator("select[name=repeat]").selectOption("4");
  await btn("Schedule session");
  await see("Session scheduled.");

  await link("Reports");
  await see("Compliance and engagement");
  await see("Monthly activity");
  await btn("Remind learners");
  await btn("Confirm");
  await see("1 inbox reminders sent");
  await btn("Prepare CSV");
  await see("Export queued.");
  for (
    let i = 0;
    i < 15 && !(await p.getByText("READY", { exact: true }).count());
    i++
  ) {
    await wait(900);
    await btn("Refresh exports");
  }
  await see("READY");
  const down = p.waitForEvent("download");
  await btn("Download CSV");
  const csv = await down;
  assert.equal(await csv.failure(), null);
  assert(
    readFileSync(await csv.path(), "utf8").includes("member@fixture.test"),
  );
  console.log(
    "PASS live compliance and engagement, scoped reminder, worker export and CSV content",
  );
  p = employee;
  await goto("/learn");
  await see("My learning");
  await btn("Notifications");
  async function mark(label) {
    const saved = p.waitForResponse(
      (r) =>
        r.url().endsWith("/notifications/read") &&
        r.request().method() === "PATCH",
    );
    await btn(label);
    const response = await saved;
    assert(response.ok());
    assert((await response.json()).count >= 1);
  }
  await mark("Mark as read");
  await mark("Mark all as read");
  await p
    .getByText("Mark as read", { exact: true })
    .first()
    .waitFor({ state: "hidden" });
  await p.reload();
  await see("My learning");
  await btn("Notifications");
  await p.locator("dialog").getByText("My courses").first().waitFor();
  assert.equal(await p.getByText("Mark as read", { exact: true }).count(), 0);
  console.log("PASS single and all notifications");
  await p.keyboard.press("Escape");
  await link("Calendar");
  await btn("Register");
  await see("Registration confirmed.");
  await btn("Cancel registration");
  await see("Registration cancelled.");
  await btn("Register");
  await see("Registration confirmed.");
  await link("Learning paths");
  await see("Safety series");
  await link("View course");
  await see("Course materials");
  await btn("Open material");
  await btn("Mark as read");
  await see("Marked as read.");
  await btn("Done");
  console.log("PASS learning path, weekly sessions and registrations");

  await link("Start lesson");
  await see("Ready to play");
  await field("note", "Study forklift safety");
  await p.locator("[name=bookmark]").check();
  await btn("Save note");
  await see("Saved to Study notes.");
  await p.getByLabel("Playback speed").selectOption("2");
  await p.locator("video").evaluate((v) => v.play());
  // First exercise ordinary navigation, then relaunch the API during a second transition.
  await link("Next lesson");
  await p
    .getByRole("heading", { name: "Second required video", exact: true })
    .waitFor();
  await see("Ready to play");
  assert.equal(await p.getByText("Session unavailable").count(), 0);
  async function verifySessions() {
    await Promise.all([owner, manager, employee].map((page) => page.reload()));
    await Promise.all([
      owner.getByText("New organization").first().waitFor(),
      manager.getByText("Compliance and engagement").first().waitFor(),
      employee.getByText("Ready to play").first().waitFor(),
    ]);
    assert((await fetch(api + "/ready")).ok);
  }
  await verifySessions();
  await link("First required video");
  await see("Ready to play");
  const previous = server;
  const exited = once(previous, "exit");
  previous.kill();
  await exited;
  await link("Next lesson");
  await p
    .getByRole("heading", { name: "Second required video", exact: true })
    .waitFor();
  await see("Ready to play");
  assert.notEqual(previous, server);
  await verifySessions();
  console.log(
    "PASS API process exit during Next lesson, restart and session restoration",
  );
  console.log("PASS Next lesson and three simultaneous sessions after reload");
  await p.getByLabel("Playback speed").selectOption("2");
  await p.locator("video").evaluate((v) => v.play());
  await see("Assessment unlocked");
  await link("Assessment");
  await btn("Start assessment");
  await btn("Confirm");
  await see("Choose green");
  await p.getByRole("radio", { name: "Green", exact: true }).check();
  await btn("Review answers");
  await btn("Submit assessment");
  await btn("Confirm");
  await see("Assessment passed");
  await see("Score 100%");
  await link("Study notes");
  await see("Study forklift safety");
  await link("Learning paths");
  await see("1 of 1 courses completed");
  await link("View course");
  await p.locator('select[name="rating"]').selectOption("5");
  await field("review", "Very useful training");
  await btn("Send feedback");
  await see("Feedback saved.");
  p = manager;
  await link("Course feedback");
  await see("Very useful training");
  console.log("PASS private notes, lesson bookmark, completion and feedback");
  await link("Calendar");
  await see("Test Employee");
  await btn("Cancel session");
  await btn("Confirm");
  await see("Session cancelled");
  console.log("PASS roster and cancellation");
  p = employee;
  await p.keyboard.press("Control+k");
  await p.locator("dialog input[type=search]").fill("Revised");
  await p.locator("dialog").getByText("Revised course").click();
  await see("Course materials");
  console.log(
    "PASS learner notices, read state, shortcut, search and navigation",
  );
  await link("Help center");
  await field("subject", "Course help");
  await field("message", "I need help with this course.");
  await btn("Submit request");
  await see("Request submitted");
  p = owner;
  await link("Help center");
  await btn("Open requests");
  await see("Course help");
  await field("response", "Please check the reading material.");
  await btn("Reply and resolve");
  await see("Response sent");
  p = employee;
  await btn("Notifications");
  await see("Support replied");
  await link("View response");
  await see("Please check the reading material.");
  console.log("PASS request, resolution and support reply notification");
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForTimeout(500);
  assert(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );

  await p.setViewportSize({ width: 1280, height: 800 });
  for (const page of [owner, manager, employee]) {
    p = page;
    const urls = await page
      .locator("aside nav a")
      .evaluateAll((links) => links.map((a) => a.pathname));
    assert(urls.length >= 8);
    for (const url of urls) {
      const link = page.locator('aside nav a[href="' + url + '"]');
      await link.click();
      await page.waitForURL(origin + url);
      await page.locator("main").waitFor();
      await page.waitForFunction(() => {
        const main = document.querySelector("main");
        return main?.innerText.trim() && !main.innerText.includes("Loading…");
      });
      const content = await page.locator("main").innerText();
      assert.doesNotMatch(
        content,
        /Session unavailable|could not contact|service is unavailable|Record unavailable|Page not found|Request failed/i,
        url,
      );
    }
    console.log("PASS sidebar screens", urls.join(", "));
  }
  for (const page of [owner, manager, employee]) {
    p = page;
    await btn("Sign out");
    await see("Work email");
    await p.reload();
    await see("Work email");
  }
  console.log("PASS logout persists across reload for all roles");
  assert.deepEqual(errors, []);
  console.log("PASS playback, progress, notes and graded assessment");
} catch (e) {
  console.log((await p?.locator("body").innerText())?.slice(-550));
  throw e;
} finally {
  await browser?.close();
  worker?.kill();
  stopApi?.();
  docker("down", "--volumes", "--timeout", "1");
}
