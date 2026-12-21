import { workspace } from "./workspace.js";
import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  getPrisma,
  withSuperAdminBypassTx as run,
} from "../src/infra/prisma.js";
import { processExport } from "../src/modules/platform/analytics.js";
const {
  org,
  key,
  second,
  videoId,
  student,
  admin,
  outsider,
  platform,
  courseId,
  id,
  userId,
  call,
} = workspace(true);

it("restricts platform administration and records session revocation without secrets", async () => {
  for (const route of [
    "users",
    "audit",
    "security",
    "plans",
    "licenses",
    "operations",
  ]) {
    expect((await call(admin, "platform/" + route)).statusCode).toBe(403);
  }
  const familyId = randomUUID(),
    tokenHash = randomUUID();
  await run((tx) =>
    tx.refreshToken.create({
      data: {
        userId,
        familyId,
        tokenHash,
        expiresAt: new Date(Date.now() + 60000),
      },
    }),
  );
  const sessions = await call(platform, "platform/security?q=" + key);
  expect(sessions.body).toContain(familyId);
  expect(sessions.body).not.toContain(tokenHash);
  expect(
    (await call(platform, "platform/security/" + familyId, "DELETE"))
      .statusCode,
  ).toBe(200);
  expect(
    (await call(platform, "platform/security?q=" + key)).body,
  ).not.toContain(familyId);
  expect((await call(platform, "platform/audit?q=" + userId)).body).toContain(
    "PLATFORM_SESSION_ENDED",
  );
  expect((await call(platform, "platform/users?q=" + key)).body).not.toContain(
    "passwordHash",
  );
});
it("records seat history, prevents stale edits, leaves renewal informational", async () => {
  const route = "platform/plans/" + org,
    body = {
      name: "Annual",
      seats: 6,
      previousId: null,
      renewAt: "2025-01-01T00:00:00Z",
    };
  expect(
    (await call(platform, route, "POST", { ...body, seats: 1 })).statusCode,
  ).toBe(409);
  const current = await call(platform, route, "POST", body);
  expect(current.statusCode).toBe(200);
  expect((await call(platform, route, "POST", body)).statusCode).toBe(409);
  expect(
    (
      await call(platform, route, "POST", {
        ...body,
        seats: 7,
        previousId: current.json().id,
      })
    ).statusCode,
  ).toBe(200);
  expect((await call(platform, route + "/history")).json().items).toHaveLength(
    2,
  );
  expect(
    await run((tx) => tx.organization.findUnique({ where: { id: org } })),
  ).toMatchObject({ status: "ACTIVE", maxEmployees: 7 });
});
it("reconciles team totals, scopes reminders and isolates queued exports", async () => {
  const teamId = randomUUID(),
    departmentId = randomUUID();
  await run(async (tx) => {
    await tx.department.create({
      data: { id: departmentId, organizationId: org, name: "Engineering" },
    });
    await tx.team.create({
      data: { id: teamId, organizationId: org, name: "App", departmentId },
    });
    await tx.user.update({ where: { id: userId }, data: { departmentId } });
    await tx.teamMembership.create({
      data: { teamId, departmentId, organizationId: org, userId },
    });
  });
  const route = "reports/insights";
  const [sql] = await run(
    (tx) =>
      tx.$queryRaw<
        { total: number }[]
      >`SELECT count(*)::int AS total FROM "CourseEnrollment" WHERE organization_id=${org}::uuid AND mandatory AND status='ACTIVE' AND due_at<now()`,
  );
  expect(
    (await call(outsider, route + "?organizationId=" + org)).statusCode,
  ).toBe(403);
  expect(
    (await call(admin, route + "?teamId=" + randomUUID())).json().groups,
  ).toEqual([]);
  const report = await call(admin, route + "?teamId=" + teamId);
  expect(report.statusCode, report.body).toBe(200);
  expect(report.json().groups).toHaveLength(3);
  for (const group of report.json().groups)
    expect(group).toMatchObject({ assigned: 1, requiredLate: sql!.total });
  for (const count of [1, 0])
    expect(
      (await call(admin, route + "/remind", "POST", { teamId })).json().count,
    ).toBe(count);
  const exp = await call(admin, "reports/exports", "POST", { teamId });
  await processExport(getPrisma());
  const url = "reports/exports/" + exp.json().id;
  expect(
    (await call(platform, url + "?organizationId=" + org)).statusCode,
  ).toBe(404);
  const result = await call(admin, url);
  expect(result.json().result[0]).toContain(student.data.email);
});
it("blocks expired access, retains history and resumes after renewal", async () => {
  const expiresAt = new Date(Date.now() - 1000);
  const grant = await run((tx) =>
    tx.organizationCourseAccess.update({
      where: { organizationId_courseId: { organizationId: org, courseId } },
      data: { expiresAt },
    }),
  );
  expect((await call(student, "learn/catalog")).body).not.toContain(courseId);
  expect((await call(student, "learn/courses")).body).not.toContain(courseId);
  expect(
    (
      await call(
        student,
        "learn/courses/" +
          courseId +
          "/videos/" +
          videoId +
          "/playback-sessions",
        "POST",
        {},
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await call(admin, "enrollments", "POST", {
        courseId,
        userId: second.data.id,
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (await call(admin, "reports/insights")).json().groups[0].assigned,
  ).toBe(1);
  const route = "platform/licenses/" + grant.id;
  expect(
    (await call(platform, "platform/licenses?state=expired")).body,
  ).toContain(grant.id);
  expect(
    (
      await call(platform, route, "PATCH", {
        previous: expiresAt.toISOString(),
        expiresAt: null,
      })
    ).statusCode,
  ).toBe(200);
  expect((await call(student, "learn/courses")).body).toContain(courseId);
});
it("publishes maintenance and allows a failed dispatch to be retried once", async () => {
  const notice = {
    message: "System update",
    startsAt: "2098-02-01T00:00:00Z",
    endsAt: "2098-02-01T01:00:00Z",
  };
  const window = await call(platform, "platform/maintenance", "POST", notice);
  expect(window.statusCode, window.body).toBe(200);
  expect((await call(student, "maintenance")).body).toContain(notice.message);
  expect(
    (await call(platform, "platform/maintenance", "POST", notice)).statusCode,
  ).toBe(409);
  expect(
    (await call(platform, "platform/maintenance/" + window.json().id, "DELETE"))
      .statusCode,
  ).toBe(200);
  const row = await run((tx) =>
    tx.outboxEvent.create({
      data: {
        organizationId: org,
        eventType: "SEND_REMINDER_EMAIL",
        status: "FAILED",
        payload: {},
      },
    }),
  );
  const ops = await call(platform, "platform/operations");
  expect(ops.statusCode, ops.body).toBe(200);
  expect(ops.body).toContain(row.id);
  expect(ops.body).not.toContain("payload");
  const retry = () =>
    call(platform, "platform/operations/" + row.id + "/retry", "POST", {
      source: "dispatch",
    });
  expect((await retry()).statusCode).toBe(200);
  expect((await retry()).statusCode).toBe(409);
});
