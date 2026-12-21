import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import {
  closePrisma,
  withSuperAdminBypassTx,
  withTenantTx,
} from "../src/infra/prisma.js";
import { closeRedisCache } from "../src/infra/redisCache.js";
import { closeRedisQueue } from "../src/infra/redisQueue.js";
import {
  createPresignedGetUrl,
  createPresignedPutUrl,
  deleteStorageObject,
  headStorageObject,
} from "../src/infra/storage.js";

const runIntegration = process.env.RUN_INTEGRATION_TESTS !== "false";

describe.skipIf(!runIntegration)("Live Docker Integration", () => {
  const orgAId = randomUUID();
  const orgBId = randomUUID();
  const userAId = randomUUID();
  const userBId = randomUUID();
  const testKey = `staging/test/${randomUUID()}.txt`;

  beforeAll(async () => {
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.createMany({
        data: [
          {
            id: orgAId,
            name: "Integration Org A",
            slug: `org-a-${orgAId.slice(0, 8)}`,
            maxEmployees: 50,
          },
          {
            id: orgBId,
            name: "Integration Org B",
            slug: `org-b-${orgBId.slice(0, 8)}`,
            maxEmployees: 50,
          },
        ],
      });

      await tx.user.createMany({
        data: [
          {
            id: userAId,
            organizationId: orgAId,
            email: `alice-${orgAId.slice(0, 8)}@orga.test`,
            fullName: "Alice Org A",
            passwordHash: "hash",
            role: "EMPLOYEE",
            status: "ACTIVE",
          },
          {
            id: userBId,
            organizationId: orgBId,
            email: `bob-${orgBId.slice(0, 8)}@orgb.test`,
            fullName: "Bob Org B",
            passwordHash: "hash",
            role: "EMPLOYEE",
            status: "ACTIVE",
          },
        ],
      });
    });
  });

  afterAll(async () => {
    await withSuperAdminBypassTx(async (tx) => {
      await tx.user.deleteMany({ where: { id: { in: [userAId, userBId] } } });
      await tx.organization.deleteMany({
        where: { id: { in: [orgAId, orgBId] } },
      });
    });
    await deleteStorageObject(testKey).catch(() => {});
    await Promise.allSettled([
      closePrisma(),
      closeRedisCache(),
      closeRedisQueue(),
    ]);
  });

  it("GET /ready verifies Postgres, Redis Cache, and Redis Queue", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "ready",
      postgres: "ok",
      redisCache: "ok",
      redisQueue: "ok",
    });
    await app.close();
  });

  it("MinIO presigned PUT + HeadObject + GET round-trip works", async () => {
    const body = "hello-minio-lms";
    const putUrl = await createPresignedPutUrl({
      key: testKey,
      contentType: "text/plain",
      contentLength: Buffer.byteLength(body),
    });

    const putRes = await fetch(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body,
    });
    expect(putRes.ok).toBe(true);

    const head = await headStorageObject(testKey);
    expect(head.ContentLength).toBe(Buffer.byteLength(body));

    const getUrl = await createPresignedGetUrl({ key: testKey });
    const getRes = await fetch(getUrl);
    expect(getRes.ok).toBe(true);
    expect(await getRes.text()).toBe(body);
  });

  it("PostgreSQL FORCE RLS isolates Org A and Org B under app_runtime", async () => {
    const orgAUsers = await withTenantTx(orgAId, async (tx) => {
      return tx.user.findMany({ select: { id: true, organizationId: true } });
    });

    expect(orgAUsers.some((u) => u.id === userAId)).toBe(true);
    expect(orgAUsers.some((u) => u.id === userBId)).toBe(false);

    // Attempting to insert a User for Org B inside Org A's RLS context must fail
    await expect(
      withTenantTx(orgAId, async (tx) => {
        await tx.user.create({
          data: {
            organizationId: orgBId,
            email: `intruder-${randomUUID().slice(0, 8)}@orgb.test`,
            fullName: "Intruder",
            passwordHash: "hash",
            role: "EMPLOYEE",
            status: "ACTIVE",
          },
        });
      }),
    ).rejects.toThrow();
  });
});
