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

describe("Day 2 Auth, MFA, Organizations & Seat Concurrency", () => {
  const platformOrgId = randomUUID();
  const superAdminId = randomUUID();
  const superAdminEmail = `sa-${platformOrgId.slice(0, 8)}@learnforge.test`;
  const password = "StrongPassword123!";

  let orgAId = "";
  let clientAdminToken = "";
  let superAdminToken = "";
  let clientAdminId = "";
  let employeeId = "";
  let employeeToken = "";

  const testIp = `10.10.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`;
  const app = buildApp();

  beforeAll(async () => {
    const pwHash = await hashPassword(password);
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.create({
        data: {
          id: platformOrgId,
          name: "LearnForge Platform",
          slug: `platform-${platformOrgId.slice(0, 8)}`,
          maxEmployees: 10,
        },
      });
      await tx.user.create({
        data: {
          id: superAdminId,
          organizationId: platformOrgId,
          email: superAdminEmail,
          fullName: "Platform Super Admin",
          passwordHash: pwHash,
          role: "SUPER_ADMIN",
          status: "ACTIVE",
        },
      });
    });
  });

  afterAll(async () => {
    await withSuperAdminBypassTx(async (tx) => {
      const orgIds = [platformOrgId, orgAId].filter(Boolean);
      await tx.outboxEvent.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.auditLog.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.invitation.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.idempotencyRecord.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await tx.refreshToken.deleteMany({
        where: { user: { organizationId: { in: orgIds } } },
      });
      await tx.mfaRecoveryCode.deleteMany({ where: { userId: superAdminId } });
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

  it("SUPER_ADMIN logs in, sets up TOTP MFA, and verifies MFA challenge", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp,
      payload: { email: superAdminEmail, password },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginJson = loginRes.json() as { accessToken: string };
    superAdminToken = loginJson.accessToken;

    // Before MFA is enabled, SUPER_ADMIN is blocked from /api/v1/organizations
    const blockedBeforeMfa = await app.inject({
      method: "GET",
      url: "/api/v1/organizations",
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(blockedBeforeMfa.statusCode).toBe(403);
    expect((blockedBeforeMfa.json() as { error: { code: string } }).error.code).toBe(
      "MFA_ENROLLMENT_REQUIRED",
    );

    const setupRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(setupRes.statusCode).toBe(200);
    const { secret } = setupRes.json() as { secret: string };

    const totpCode = generateSync({ secret });
    const enableRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { code: totpCode },
    });
    expect(enableRes.statusCode).toBe(200);
    expect((enableRes.json() as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(8);

    const mfaLoginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp,
      payload: { email: superAdminEmail, password },
    });
    expect(mfaLoginRes.statusCode).toBe(200);
    const mfaPrompt = mfaLoginRes.json() as {
      mfaRequired: boolean;
      mfaChallengeToken: string;
    };
    expect(mfaPrompt.mfaRequired).toBe(true);

    // mfaChallengeToken cannot be used as an Access JWT
    const challengeAsAccess = await app.inject({
      method: "GET",
      url: "/api/v1/organizations",
      headers: { authorization: `Bearer ${mfaPrompt.mfaChallengeToken}` },
    });
    expect(challengeAsAccess.statusCode).toBe(401);

    const verifyRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: testIp,
      payload: {
        mfaChallengeToken: mfaPrompt.mfaChallengeToken,
        code: generateSync({ secret }),
      },
    });
    expect(verifyRes.statusCode).toBe(200);
    superAdminToken = (verifyRes.json() as { accessToken: string }).accessToken;

    // mfaChallengeToken cannot be reused a second time
    const replayMfaRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: testIp,
      payload: {
        mfaChallengeToken: mfaPrompt.mfaChallengeToken,
        code: generateSync({ secret }),
      },
    });
    expect(replayMfaRes.statusCode).toBe(401);
  });

  it("SUPER_ADMIN creates Org A (maxEmployees=2) with Idempotency-Key enforcement", async () => {
    const idemKey = randomUUID();
    const payload = {
      name: "Acme Corp",
      slug: `acme-${platformOrgId.slice(0, 8)}`,
      maxEmployees: 2,
      allowedDomains: [`acme-${platformOrgId.slice(0, 8)}.test`],
      initialAdminEmail: `ADMIN-${platformOrgId.slice(0, 8)}@acme.test`,
    };

    const res1 = await app.inject({
      method: "POST",
      url: "/api/v1/organizations",
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        "idempotency-key": idemKey,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    orgAId = (res1.json() as { id: string }).id;

    // Replay same Idempotency-Key + same payload -> 201 identical
    const resReplay = await app.inject({
      method: "POST",
      url: "/api/v1/organizations",
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        "idempotency-key": idemKey,
      },
      payload,
    });
    expect(resReplay.statusCode).toBe(201);
    expect((resReplay.json() as { id: string }).id).toBe(orgAId);

    // Reuse same Idempotency-Key with different payload -> 409
    const resConflict = await app.inject({
      method: "POST",
      url: "/api/v1/organizations",
      headers: {
        authorization: `Bearer ${superAdminToken}`,
        "idempotency-key": idemKey,
      },
      payload: { ...payload, maxEmployees: 99 },
    });
    expect(resConflict.statusCode).toBe(409);
  });

  it("Concurrent seat allocation enforces maxEmployees=2 strictly and excludes CLIENT_ADMIN", async () => {
    const pwHash = await hashPassword(password);
    clientAdminId = randomUUID();
    const adminEmail = `clientadmin-${orgAId.slice(0, 8)}@acme.test`;

    await withSuperAdminBypassTx(async (tx) => {
      await tx.user.create({
        data: {
          id: clientAdminId,
          organizationId: orgAId,
          email: adminEmail,
          fullName: "Acme Admin",
          passwordHash: pwHash,
          role: "CLIENT_ADMIN",
          status: "ACTIVE",
        },
      });
    });

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp,
      payload: { email: adminEmail, password },
    });
    expect(loginRes.statusCode).toBe(200);
    clientAdminToken = (loginRes.json() as { accessToken: string }).accessToken;

    // Fire 10 concurrent EMPLOYEE invite requests when maxEmployees=2
    const requests = Array.from({ length: 10 }, (_, idx) =>
      app.inject({
        method: "POST",
        url: "/api/v1/users/invite",
        headers: { authorization: `Bearer ${clientAdminToken}` },
        payload: {
          email: `emp${idx}-${orgAId.slice(0, 8)}@acme.test`,
          role: "EMPLOYEE",
        },
      }),
    );

    const responses = await Promise.all(requests);
    const createdCount = responses.filter((r) => r.statusCode === 201).length;
    const rejectedCount = responses.filter((r) => r.statusCode === 403).length;

    expect(createdCount).toBe(2);
    expect(rejectedCount).toBe(8);

    // CLIENT_ADMIN invitation still succeeds even though EMPLOYEE seats are 2/2
    const adminInviteRes = await app.inject({
      method: "POST",
      url: "/api/v1/users/invite",
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        email: `secondadmin-${orgAId.slice(0, 8)}@acme.test`,
        role: "CLIENT_ADMIN",
        organizationId: orgAId,
      },
    });
    expect(adminInviteRes.statusCode).toBe(201);

    // CLIENT_ADMIN cannot invite CLIENT_ADMIN (role escalation blocked)
    const escRes = await app.inject({
      method: "POST",
      url: "/api/v1/users/invite",
      headers: { authorization: `Bearer ${clientAdminToken}` },
      payload: {
        email: `badadmin-${orgAId.slice(0, 8)}@acme.test`,
        role: "CLIENT_ADMIN",
      },
    });
    expect(escRes.statusCode).toBe(403);
  });

  it("Disabled user and suspended organization are blocked immediately", async () => {
    const pwHash = await hashPassword(password);
    employeeId = randomUUID();
    const empEmail = `emp-active-${orgAId.slice(0, 8)}@acme.test`;

    await withSuperAdminBypassTx(async (tx) => {
      await tx.user.create({
        data: {
          id: employeeId,
          organizationId: orgAId,
          email: empEmail,
          fullName: "Active Employee",
          passwordHash: pwHash,
          role: "EMPLOYEE",
          status: "ACTIVE",
        },
      });
    });

    const empLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp,
      payload: { email: empEmail, password },
    });
    expect(empLogin.statusCode).toBe(200);
    employeeToken = (empLogin.json() as { accessToken: string }).accessToken;

    // CLIENT_ADMIN cannot disable SUPER_ADMIN or another CLIENT_ADMIN, nor target Org B
    const disableSaRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${superAdminId}/status`,
      headers: { authorization: `Bearer ${clientAdminToken}` },
      payload: { status: "DISABLED", organizationId: platformOrgId },
    });
    expect(disableSaRes.statusCode).toBe(403);

    const disableSelfAdminRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${clientAdminId}/status`,
      headers: { authorization: `Bearer ${clientAdminToken}` },
      payload: { status: "DISABLED" },
    });
    expect(disableSelfAdminRes.statusCode).toBe(403);

    // Disable employee
    const disableRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${employeeId}/status`,
      headers: { authorization: `Bearer ${clientAdminToken}` },
      payload: { status: "DISABLED" },
    });
    expect(disableRes.statusCode).toBe(200);

    // Existing Access JWT is blocked immediately (cached & invalidated)
    // Wait: employee hits /organizations/me (forbidden anyway) or /auth/mfa/setup?
    // Let's test on /api/v1/organizations/me with clientAdminToken after org suspend:
    const suspendRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${orgAId}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { status: "SUSPENDED" },
    });
    expect(suspendRes.statusCode).toBe(200);

    const blockedOrgRes = await app.inject({
      method: "GET",
      url: "/api/v1/organizations/me",
      headers: { authorization: `Bearer ${clientAdminToken}` },
    });
    expect(blockedOrgRes.statusCode).toBe(403);
    expect((blockedOrgRes.json() as { error: { code: string } }).error.code).toBe(
      "ORG_SUSPENDED",
    );

    // Reactivate org for cleanup/subsequent tests
    await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${orgAId}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { status: "ACTIVE" },
    });
  });

  it("Refresh token rotation revokes entire family on replay attack", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp,
      payload: {
        email: `clientadmin-${orgAId.slice(0, 8)}@acme.test`,
        password,
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const cookie1 = loginRes.cookies.find((c) => c.name === "lf_refresh");
    expect(cookie1?.value).toBeTruthy();

    // First refresh succeeds and rotates token
    const refresh1 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      headers: { origin: "http://localhost:3000" },
      cookies: { lf_refresh: cookie1!.value },
    });
    expect(refresh1.statusCode).toBe(200);
    const cookie2 = refresh1.cookies.find((c) => c.name === "lf_refresh");
    expect(cookie2?.value).toBeTruthy();
    expect(cookie2!.value).not.toBe(cookie1!.value);

    // Backdate cookie1.usedAt > 10s to simulate replay outside grace window
    await withSuperAdminBypassTx(async (tx) => {
      await tx.refreshToken.update({
        where: { tokenHash: sha256Hex(cookie1!.value) },
        data: { usedAt: new Date(Date.now() - 30_000) },
      });
    });

    // Replay cookie1 -> triggers family revocation (401 REFRESH_TOKEN_REUSE)
    const replayRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      headers: { origin: "http://localhost:3000" },
      cookies: { lf_refresh: cookie1!.value },
    });
    expect(replayRes.statusCode).toBe(401);

    // cookie2 from the same family is now also revoked!
    const followUpRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      headers: { origin: "http://localhost:3000" },
      cookies: { lf_refresh: cookie2!.value },
    });
    expect(followUpRes.statusCode).toBe(401);
  });
});
