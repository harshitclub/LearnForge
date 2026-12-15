import "dotenv/config";
import { randomUUID } from "node:crypto";
import { generateSync } from "otplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, sha256Hex } from "../src/infra/crypto.js";
import {
  closePrisma,
  withSuperAdminBypassTx,
} from "../src/infra/prisma.js";
import { closeRedisCache } from "../src/infra/redisCache.js";
import { closeRedisQueue } from "../src/infra/redisQueue.js";

describe("Day 2 Security & Concurrency Regressions", () => {
  const orgId = randomUUID();
  const saOrgId = randomUUID();
  const saId = randomUUID();
  const adminId = randomUUID();
  const pendingUserId = randomUUID();
  const password = "StrongPassword123!";
  const saEmail = `sa-reg-${saOrgId.slice(0, 8)}@learnforge.test`;
  const adminEmail = `admin-reg-${orgId.slice(0, 8)}@reg.test`;

  let saToken = "";
  let adminToken = "";
  let recoveryCodes: string[] = [];

  const testIp = `10.20.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`;
  const app = buildApp();

  beforeAll(async () => {
    const pwHash = await hashPassword(password);
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.createMany({
        data: [
          {
            id: saOrgId,
            name: "SA Regression Org",
            slug: `sa-reg-${saOrgId.slice(0, 8)}`,
            maxEmployees: 5,
          },
          {
            id: orgId,
            name: "Client Regression Org",
            slug: `reg-${orgId.slice(0, 8)}`,
            maxEmployees: 2,
          },
        ],
      });

      await tx.user.createMany({
        data: [
          {
            id: saId,
            organizationId: saOrgId,
            email: saEmail,
            fullName: "SA Regression",
            passwordHash: pwHash,
            role: "SUPER_ADMIN",
            status: "ACTIVE",
          },
          {
            id: adminId,
            organizationId: orgId,
            email: adminEmail,
            fullName: "Admin Regression",
            passwordHash: pwHash,
            role: "CLIENT_ADMIN",
            status: "ACTIVE",
          },
          {
            id: pendingUserId,
            organizationId: orgId,
            email: `pending-${orgId.slice(0, 8)}@reg.test`,
            fullName: "Pending User",
            passwordHash: pwHash,
            role: "EMPLOYEE",
            status: "PENDING_VERIFICATION",
          },
        ],
      });
    });

    // Enroll SA MFA and get tokens
    const saLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: saEmail, password },
    });
    const saSetupToken = (saLogin.json() as { accessToken: string }).accessToken;
    const setupRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: { authorization: `Bearer ${saSetupToken}` },
    });
    const { secret } = setupRes.json() as { secret: string };
    const enableRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: { authorization: `Bearer ${saSetupToken}` },
      payload: { code: generateSync({ secret }) },
    });
    recoveryCodes = (enableRes.json() as { recoveryCodes: string[] }).recoveryCodes;

    const saMfaLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: saEmail, password },
    });
    const { mfaChallengeToken } = saMfaLogin.json() as { mfaChallengeToken: string };
    const verifyRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: testIp,
      payload: { mfaChallengeToken, code: generateSync({ secret }) },
    });
    saToken = (verifyRes.json() as { accessToken: string }).accessToken;

    const adminLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp,
      payload: { email: adminEmail, password },
    });
    adminToken = (adminLogin.json() as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    await withSuperAdminBypassTx(async (tx) => {
      const orgIds = [saOrgId, orgId];
      await tx.outboxEvent.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.auditLog.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.invitation.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.idempotencyRecord.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await tx.refreshToken.deleteMany({
        where: { user: { organizationId: { in: orgIds } } },
      });
      await tx.mfaRecoveryCode.deleteMany({ where: { userId: saId } });
      await tx.user.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.organization.deleteMany({ where: { id: { in: orgIds } } });
    });
    await app.close();
    await Promise.allSettled([
      closePrisma(),
      closeRedisCache(),
      closeRedisQueue(),
    ]);
  });

  it("Prevents replacing already-enabled MFA and consumes recovery codes atomically", async () => {
    const reSetupRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: { authorization: `Bearer ${saToken}` },
    });
    expect(reSetupRes.statusCode).toBe(409);

    // Use recovery code #0 once -> succeeds
    const login1 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: `${testIp}-mfa`,
      payload: { email: saEmail, password },
    });
    expect(login1.statusCode).toBe(200);
    const challenge1 = (login1.json() as { mfaChallengeToken: string }).mfaChallengeToken;
    const verify1 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: `${testIp}-mfa`,
      payload: { mfaChallengeToken: challenge1, code: recoveryCodes[0]! },
    });
    expect(verify1.statusCode).toBe(200);

    // Reuse same recovery code #0 -> fails
    const login2 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: `${testIp}-mfa`,
      payload: { email: saEmail, password },
    });
    expect(login2.statusCode).toBe(200);
    const challenge2 = (login2.json() as { mfaChallengeToken: string }).mfaChallengeToken;
    const verify2 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: `${testIp}-mfa`,
      payload: { mfaChallengeToken: challenge2, code: recoveryCodes[0]! },
    });
    expect(verify2.statusCode).toBe(401);
  });

  it("Concurrent identical Idempotency-Key requests execute mutation only once", async () => {
    const key = randomUUID();
    const targetEmail = `idem-${orgId.slice(0, 8)}@reg.test`;
    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/users/invite",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "idempotency-key": key,
        },
        payload: { email: targetEmail, role: "EMPLOYEE" },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/users/invite",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "idempotency-key": key,
        },
        payload: { email: targetEmail, role: "EMPLOYEE" },
      }),
    ]);

    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect((r1.json() as { id: string }).id).toBe((r2.json() as { id: string }).id);
  });

  it("Replaces expired PENDING invitation cleanly without unique constraint error", async () => {
    const expiredEmail = `expired-${orgId.slice(0, 8)}@reg.test`;
    await withSuperAdminBypassTx(async (tx) => {
      await tx.invitation.create({
        data: {
          organizationId: orgId,
          email: expiredEmail,
          role: "EMPLOYEE",
          tokenHash: sha256Hex(randomUUID()),
          status: "PENDING",
          invitedById: adminId,
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
    });

    // Lower maxEmployees to 1 (pendingUserId already consumes 1 seat), then raise to 3
    // Actually pendingUserId + idem invite = 2 seats, so raise to 3 first:
    await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${orgId}`,
      headers: { authorization: `Bearer ${saToken}` },
      payload: { maxEmployees: 3 },
    });

    const replaceRes = await app.inject({
      method: "POST",
      url: "/api/v1/users/invite",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { email: expiredEmail, role: "EMPLOYEE" },
    });
    expect(replaceRes.statusCode).toBe(201);
  });

  it("Blocks direct activation of PENDING_VERIFICATION user and allows zero-seat CLIENT_ADMIN invite when over cap", async () => {
    const activateRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${pendingUserId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: "ACTIVE" },
    });
    expect(activateRes.statusCode).toBe(409);

    // Downgrade maxEmployees below current consumedSeats (currently 3 consumed -> set cap to 1)
    await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${orgId}`,
      headers: { authorization: `Bearer ${saToken}` },
      payload: { maxEmployees: 1 },
    });

    const empInvite = await app.inject({
      method: "POST",
      url: "/api/v1/users/invite",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { email: `overcap-${orgId.slice(0, 8)}@reg.test`, role: "EMPLOYEE" },
    });
    expect(empInvite.statusCode).toBe(403);

    const clientAdminInvite = await app.inject({
      method: "POST",
      url: "/api/v1/users/invite",
      headers: { authorization: `Bearer ${saToken}` },
      payload: {
        email: `ca-overcap-${orgId.slice(0, 8)}@reg.test`,
        role: "CLIENT_ADMIN",
        organizationId: orgId,
      },
    });
    expect(clientAdminInvite.statusCode).toBe(201);
  });

  it("Rejects /auth/refresh missing Origin/Referer and preserves 429 rate-limit status", async () => {
    const noOriginRefresh = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
    });
    expect(noOriginRefresh.statusCode).toBe(403);
    expect((noOriginRefresh.json() as { error: { code: string } }).error.code).toBe(
      "CSRF_ORIGIN_MISSING",
    );

    // Trigger local/Redis rate limit (>10 requests from unique IP on /auth/forgot-password max=5)
    const testIp = "10.99.99.99";
    const results = [];
    for (let i = 0; i < 6; i++) {
      results.push(
        await app.inject({
          method: "POST",
          url: "/api/v1/auth/forgot-password",
          remoteAddress: testIp,
          payload: { email: "nobody@reg.test" },
        }),
      );
    }
    expect(results[5]!.statusCode).toBe(429);
  });
});
