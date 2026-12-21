import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { workspace } from "./workspace.js";
import { withSuperAdminBypassTx as db } from "../src/infra/prisma.js";
import { resolveTenantContext } from "../src/shared/plugins/tenant.js";
const {
  app,
  call,
  org,
  other,
  student,
  admin,
  platform,
  second,
  courseId,
  courseVersionId,
} = workspace();
const origin = process.env.FRONTEND_ORIGIN!;
const members = "organizations/" + org + "/members";
const published = "courses/" + courseId + "/versions/" + courseVersionId;
it("exposes health and request metrics while enforcing the tenant boundary", async () => {
  expect((await app.inject("/health")).json()).toEqual({ status: "ok" });
  expect((await app.inject("/metrics")).body).toContain("http_requests_total");
  const actor = {
    userId: admin.data.id,
    organizationId: org,
    role: "CLIENT_ADMIN" as const,
  };
  expect(resolveTenantContext(actor, org)).toBe(org);
  expect(() => resolveTenantContext(actor, other)).toThrow(
    /Cross-organization/,
  );
  expect(resolveTenantContext({ ...actor, role: "SUPER_ADMIN" }, other)).toBe(
    other,
  );
});
it.each([
  ["DELETE", published + "/resources/" + randomUUID()],
  ["PATCH", members + "/" + student.data.id],
  ["PATCH", "notifications/read"],
  ["POST", "videos/uploads/init"],
  ["GET", "auth/me"],
])("permits credentialed browser preflight for %s %s", async (method, path) => {
  const r = await app.inject({
    method: "OPTIONS",
    url: "/api/v1/" + path,
    headers: {
      origin,
      "access-control-request-method": method,
      "access-control-request-headers":
        "authorization,content-type,idempotency-key",
    },
  });
  expect(r.statusCode).toBe(204);
  expect(r.headers["access-control-allow-origin"]).toBe(origin);
  expect(r.headers["access-control-allow-credentials"]).toBe("true");
  expect(
    String(r.headers["access-control-allow-methods"]).split(/,\s*/),
  ).toContain(method);
  expect(
    String(r.headers["access-control-allow-headers"])
      .toLowerCase()
      .split(/,\s*/),
  ).toEqual(
    expect.arrayContaining([
      "authorization",
      "content-type",
      "idempotency-key",
    ]),
  );
});
it("does not authorize an unrelated origin", async () => {
  const origin = "https://untrusted.invalid";
  const res = await app.inject({
    method: "OPTIONS",
    url: "/api/v1/notifications/read",
    headers: { origin, "access-control-request-method": "PATCH" },
  });
  expect(res.headers["access-control-allow-origin"]).not.toBe(origin);
});
const question = {
  prompt: "Pick the green color",
  points: 1,
  options: [
    { label: "Green", isCorrect: true },
    { label: "Red", isCorrect: false },
  ],
};
async function draft() {
  const res = await call(platform, "courses", "POST", {
    title: "Draft " + randomUUID(),
    description: "Testing author actions.",
  });
  expect(res.statusCode).toBe(201);
  const course = res.json();
  return "courses/" + course.id + "/versions/" + course.versions[0].id;
}
it.each([
  { kind: "PDF", file: Buffer.from("%PDF-1.4\n%%EOF").toString("base64") },
  { kind: "READING", content: "Read this" },
  { kind: "PRACTICE", quiz: [question] },
])(
  "persists removal of $kind and prevents unauthorized or published edits",
  async (material) => {
    const path = (await draft()) + "/resources";
    const saved = await call(platform, path, "POST", {
      ...material,
      title: "Study guide",
      moduleName: "Lessons",
    });
    expect(saved.statusCode).toBe(200);
    const row = path + "/" + saved.json().id;
    expect((await call(platform, row)).json().kind).toBe(material.kind);
    expect((await call(admin, row, "DELETE")).statusCode).toBe(403);
    expect(
      (
        await call(
          platform,
          published + "/resources/" + saved.json().id,
          "DELETE",
        )
      ).statusCode,
    ).toBe(409);
    const removed = await call(platform, row, "DELETE");
    expect(removed.statusCode).toBe(200);
    expect(removed.headers["access-control-allow-origin"]).toBe(origin);
    expect((await call(platform, path)).json()).toEqual([]);
    expect((await call(platform, row)).statusCode).toBe(404);
    expect((await call(platform, row, "DELETE")).statusCode).toBe(404);
  },
);
it("rejects visually identical answers for grading, the bank and practice", async () => {
  const path = await draft();
  const duplicate = {
    ...question,
    options: [
      { label: " A  B ", isCorrect: true },
      { label: "A B", isCorrect: false },
    ],
  };
  const submit = (q: typeof question) =>
    call(platform, path + "/assessment", "POST", {
      maxAttempts: 2,
      passingScorePercent: 80,
      timeLimitMinutes: 10,
      questions: [{ ...q, orderIndex: 1 }],
    });
  expect((await submit(duplicate)).json().error.code).toBe("DUPLICATE_OPTIONS");
  expect(
    (await call(platform, "question-bank", "POST", { question: duplicate }))
      .statusCode,
  ).toBe(400);
  expect(
    (
      await call(platform, path + "/resources", "POST", {
        title: "Practice",
        moduleName: "Lessons",
        kind: "PRACTICE",
        quiz: [duplicate],
      })
    ).statusCode,
  ).toBe(400);
  expect((await submit(question)).statusCode).toBe(201);
});
it("saves and clears a manager and team with a fresh directory read after each edit", async () => {
  const base = "organizations/" + org;
  const departmentId = (
    await call(admin, base + "/departments", "POST", { name: "Engineering" })
  ).json().id;
  const team = (
    await call(admin, base + "/teams", "POST", {
      name: "Backend",
      departmentId,
    })
  ).json().id;
  const user = student.data.id;
  const update = (managerId: string | null, teamIds: string[]) =>
    call(admin, members + "/" + user, "PATCH", {
      departmentId,
      managerId,
      teamIds,
    });
  const read = async () =>
    (await call(admin, members))
      .json()
      .items.find((x: { id: string }) => x.id === user);
  expect((await update(admin.data.id, [team])).statusCode).toBe(200);
  expect(await read()).toMatchObject({
    manager: { id: admin.data.id },
    teams: [{ id: team }],
  });
  expect((await update(null, [])).statusCode).toBe(200);
  expect(await read()).toMatchObject({ manager: null, teams: [] });
});
it("marks one, then all, without changing a colleague's inbox", async () => {
  const notes = [student, student, second].map((u) => ({
    id: randomUUID(),
    organizationId: org,
    userId: u.data.id,
    kind: "ASSIGNMENT",
    sourceId: randomUUID(),
    generation: new Date(),
    message: "Course assigned",
  }));
  await db((tx) => tx.notification.createMany({ data: notes }));
  const count = async (actor: typeof student) =>
    (await call(actor, "notifications/unread")).json().count;
  expect(await count(student)).toBe(2);
  await call(student, "notifications/read", "PATCH", { id: notes[0]!.id });
  expect(await count(student)).toBe(1);
  await call(student, "notifications/read", "PATCH", { all: true });
  expect(await count(student)).toBe(0);
  expect(await count(second)).toBe(1);
});
