import { workspace } from "./workspace.js";
import { it, expect } from "vitest";
import {
  getPrisma,
  withSuperAdminBypassTx as run,
} from "../src/infra/prisma.js";
import { scheduleReminders } from "../src/modules/notifications/reminders.js";
import {
  processEmailJob,
  type EmailJobData,
} from "../src/workers/email.worker.js";
import type { Job } from "bullmq";

const { org, key, student, admin, outsider, platform, id, userId, call } =
  workspace();

it("limits search by role, license and organization", async () => {
  const path = "search?q=" + key;
  expect(
    (await call(student, path))
      .json()
      .items.map((i: { kind: string }) => i.kind),
  ).toEqual(["Course"]);
  expect((await call(outsider, path)).json().items).toEqual([]);
  expect((await call(admin, path)).json().items).toHaveLength(2);
});
it("keeps tickets and read state private and resolves once", async () => {
  const ticket = await call(student, "support", "POST", {
    subject: "Access issue",
    message: "My assigned lesson will not open",
  });
  expect(ticket.statusCode).toBe(201);
  const { id } = ticket.json();
  expect((await call(admin, "support?scope=open")).json().items).toEqual([]);
  expect((await call(platform, "support?scope=open")).body).toContain(id);
  const resolve = (who: typeof admin) =>
    call(who, "support/" + id + "/resolve", "PATCH", {
      response: "Access restored",
    });
  expect((await resolve(outsider)).statusCode).toBe(403);
  expect((await resolve(platform)).statusCode).toBe(200);
  expect((await resolve(platform)).statusCode).toBe(404);
  expect((await call(student, "support")).body).toContain("Access restored");
  const note = (await call(student, "notifications")).json().items[0];
  expect(
    (await call(admin, "notifications/read", "PATCH", { id: note.id })).json()
      .count,
  ).toBe(0);
  expect((await call(student, "notifications/unread")).json().count).toBe(1);
  expect(
    (await call(student, "notifications/read", "PATCH", { all: true })).json()
      .count,
  ).toBe(1);
  expect((await call(student, "notifications/unread")).json().count).toBe(0);
});
it("deduplicates reminder scans and retries and stops stale mail", async () => {
  const db = getPrisma(),
    scan = () => scheduleReminders(db);
  await Promise.all([scan(), scan()]);
  await scan();
  const events = () =>
    run((tx) =>
      tx.outboxEvent.findMany({
        where: { organizationId: org, eventType: "SEND_REMINDER_EMAIL" },
      }),
    );
  const sent = await events();
  expect(sent).toHaveLength(1);
  let calls = 0;
  const send = (e: (typeof sent)[number]) =>
    processEmailJob(
      db,
      {
        data: {
          outboxEventId: e.id,
          organizationId: org,
          eventType: e.eventType,
          payload: e.payload,
        },
      } as Job<EmailJobData>,
      async () => {
        calls++;
        return { messageId: "ok" };
      },
    );
  await send(sent[0]!);
  await send(sent[0]!);
  expect(calls).toBe(1);
  await run((tx) =>
    tx.courseEnrollment.update({
      where: { id },
      data: { dueAt: new Date(Date.now() - 1000) },
    }),
  );
  await scan();
  const overdue = (await events()).find((e) => e.id !== sent[0]!.id)!;
  for (const status of ["COMPLETED", "REVOKED"] as const) {
    await run((tx) =>
      tx.courseEnrollment.update({ where: { id }, data: { status } }),
    );
    await send(overdue);
  }
  await run((tx) =>
    tx.courseEnrollment.update({
      where: { id },
      data: { status: "ACTIVE", dueAt: new Date(Date.now() + 7200000) },
    }),
  );
  await send(overdue);
  await run((tx) =>
    tx.user.update({
      where: { id: userId },
      data: { trainingAnnouncements: false },
    }),
  );
  await scan();
  expect((await events()).length).toBe(2);
  expect(calls).toBe(1);
  expect((await call(student, "notifications")).body).toContain("Overdue");
});
