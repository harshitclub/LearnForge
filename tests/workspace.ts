import "dotenv/config";
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll } from "vitest";
import { buildApp } from "../src/app.js";
import { signAccessJwt } from "../src/infra/crypto.js";
import { withSuperAdminBypassTx as run } from "../src/infra/prisma.js";
import { shutdown } from "./lifecycle.js";
export function workspace(overdue = false) {
  const app = buildApp(),
    org = randomUUID(),
    other = randomUUID(),
    key = randomUUID().slice(0, 10);
  function person(
    organizationId: string,
    role: "EMPLOYEE" | "SUPER_ADMIN" | "CLIENT_ADMIN",
  ) {
    const id = randomUUID();
    return {
      data: {
        id,
        organizationId,
        role,
        status: "ACTIVE" as const,
        email: id + "@test.invalid",
        fullName: role + key,
        passwordHash: "unused",
      },
      token: signAccessJwt({ sub: id, orgId: organizationId, tv: 1, role }),
    };
  }
  const second = person(org, "EMPLOYEE"),
    videoId = randomUUID(),
    next = randomUUID();
  const student = person(org, "EMPLOYEE"),
    admin = person(org, "CLIENT_ADMIN"),
    outsider = person(other, "CLIENT_ADMIN"),
    platform = person(other, "SUPER_ADMIN");
  const courseId = randomUUID(),
    courseVersionId = randomUUID(),
    id = randomUUID(),
    userId = student.data.id;
  beforeAll(async () =>
    run(async (tx) => {
      await tx.organization.createMany({
        data: [org, other].map((id) => ({
          id,
          name: "Fixture",
          slug: id,
          maxEmployees: 10,
        })),
      });
      await tx.user.createMany({
        data: [second, student, admin, outsider, platform].map((x) =>
          x === second ? { ...x.data, fullName: "Second learner" } : x.data,
        ),
      });
      await tx.course.create({
        data: {
          id: courseId,
          title: "Training" + key,
          description: "Fixture",
          status: "ACTIVE",
          accesses: { create: { organizationId: org } },
          versions: {
            create: {
              id: courseVersionId,
              versionNumber: 1,
              status: "PUBLISHED",
            },
          },
        },
      });
      await tx.course.create({
        data: {
          id: next,
          title: "Next",
          description: "test",
          status: "ACTIVE",
          accesses: { create: { organizationId: org } },
          versions: { create: { versionNumber: 1, status: "PUBLISHED" } },
        },
      });
      await tx.video.create({
        data: {
          id: videoId,
          title: "Intro",
          durationSeconds: 60,
          status: "READY",
        },
      });
      await tx.courseVersionVideo.create({
        data: { courseVersionId, videoId, orderIndex: 1 },
      });
      await tx.courseEnrollment.create({
        data: {
          id,
          organizationId: org,
          userId,
          courseId,
          courseVersionId,
          mandatory: overdue,
          dueAt: new Date(Date.now() + (overdue ? -1 : 1) * 3600000),
        },
      });
    }),
  );
  afterAll(() => shutdown(app));
  function call(
    actor: typeof admin,
    path: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    payload?: Record<string, unknown>,
  ) {
    return app.inject({
      method,
      url: "/api/v1/" + path,
      headers: {
        origin: process.env.FRONTEND_ORIGIN!,
        authorization: "Bearer " + actor.token,
      },
      ...(payload ? { payload } : {}),
    });
  }

  return {
    app,
    org,
    other,
    key,
    second,
    videoId,
    next,
    student,
    admin,
    outsider,
    platform,
    courseId,
    courseVersionId,
    id,
    userId,
    call,
  };
}
