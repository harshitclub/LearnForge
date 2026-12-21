import { shutdown } from "./lifecycle.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, sha256Hex } from "../src/infra/crypto.js";
import { withSuperAdminBypassTx } from "../src/infra/prisma.js";

describe("Security & Concurrency Regressions", () => {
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

    const saLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: saEmail, password },
    });
    expect(saLogin.statusCode).toBe(200);
    saToken = (saLogin.json() as { accessToken: string }).accessToken;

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
      await tx.outboxEvent.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await tx.auditLog.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await tx.invitation.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await tx.idempotencyRecord.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await tx.refreshToken.deleteMany({
        where: { user: { organizationId: { in: orgIds } } },
      });
      await tx.user.deleteMany({ where: { organizationId: { in: orgIds } } });
      await tx.organization.deleteMany({ where: { id: { in: orgIds } } });
    });
    await shutdown(app);
  });

  it("scopes teams, paginates the directory and prevents manager cycles without using seats", async () => {
    const base = "/api/v1/organizations/" + orgId;
    const headers = { authorization: "Bearer " + adminToken };
    const call = (
      method: "POST" | "PATCH" | "DELETE",
      path: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        url: base + path,
        headers,
        method,
        ...(payload ? { payload } : {}),
      });
    const seats = async () =>
      (await app.inject({ url: "/api/v1/organizations/me", headers })).json()
        .seatStats.consumedSeats;
    const before = await seats();
    const departmentId = (
      await call("POST", "/departments", { name: "Design" })
    ).json().id;
    expect(
      (await call("POST", "/departments", { name: "design" })).statusCode,
    ).toBe(409);
    const team = (
      await call("POST", "/teams", { departmentId, name: "Product" })
    ).json().id;
    expect(
      (
        await app.inject({
          url: base.replace(orgId, saOrgId) + "/structure",
          headers,
        })
      ).statusCode,
    ).toBe(403);
    const assign = (
      user: string,
      managerId: string | null,
      teamIds: string[] = [],
    ) =>
      call("PATCH", "/members/" + user, { managerId, teamIds, departmentId });
    expect((await assign(pendingUserId, saId)).statusCode).toBe(400);
    expect((await assign(adminId, adminId)).statusCode).toBe(400);
    expect((await assign(pendingUserId, adminId, [team])).statusCode).toBe(200);
    expect((await call("DELETE", "/teams/" + team)).statusCode).toBe(409);
    expect(
      (
        await app.inject({
          url: base + "/members?q=Pending&teamId=" + team,
          headers,
        })
      ).json().items,
    ).toMatchObject([{ id: pendingUserId, manager: { id: adminId } }]);
    const page = (
      await app.inject({ url: base + "/members?limit=1", headers })
    ).json();
    expect(
      (
        await app.inject({
          url: base + "/members?cursor=" + page.nextCursor,
          headers,
        })
      ).json().items,
    ).toHaveLength(1);
    await withSuperAdminBypassTx(async (tx) => {
      await tx.user.update({
        where: { id: pendingUserId },
        data: { status: "ACTIVE" },
      });
    });
    try {
      expect((await assign(adminId, pendingUserId)).statusCode).toBe(400);
    } finally {
      await withSuperAdminBypassTx(async (tx) => {
        await tx.user.update({
          where: { id: pendingUserId },
          data: { status: "PENDING_VERIFICATION" },
        });
      });
    }
    expect(
      (
        await call("PATCH", "/members/" + pendingUserId, {
          departmentId: null,
          managerId: null,
          teamIds: [],
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await call("PATCH", "/teams/" + team, { name: "Research" })).statusCode,
    ).toBe(200);
    expect((await call("DELETE", "/teams/" + team)).statusCode).toBe(200);
    expect(
      (await call("DELETE", "/departments/" + departmentId)).statusCode,
    ).toBe(200);
    expect(await seats()).toBe(before);
  });

  it("scopes workspace changes and publishes only active branding", async () => {
    const url = "/api/v1/organizations/" + orgId + "/settings";
    const headers = { authorization: "Bearer " + adminToken };
    const publicUrl =
      "/api/v1/public/organizations/reg-" + orgId.slice(0, 8) + "/branding";
    expect((await app.inject({ url: publicUrl })).json()).toEqual({
      name: "Client Regression Org",
      logo: null,
    });
    expect(
      (await app.inject({ url: url.replace(orgId, saOrgId), headers }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url,
          headers,
          payload: { maxEmployees: 400 },
        })
      ).statusCode,
    ).toBe(400);
    const saved = await app.inject({
      method: "PATCH",
      url,
      headers,
      payload: {
        displayName: "New name",
        logoInitials: "nn",
        trainingAlerts: false,
      },
    });
    expect(saved.statusCode).toBe(200);
    expect((await app.inject({ url, headers })).json()).toEqual({
      displayName: "New name",
      logoInitials: "NN",
      trainingAlerts: false,
    });
    const branding = { name: "New name", logo: "NN" };
    expect((await app.inject({ url: publicUrl })).json()).toEqual(branding);
    expect(
      (await app.inject({ url: "/api/v1/auth/me", headers })).json().branding,
    ).toEqual(branding);
    expect(
      (
        await app.inject({
          url: "/api/v1/auth/me",
          headers: { authorization: "Bearer " + saToken },
        })
      ).json().branding,
    ).toBeNull();
    expect(
      (await app.inject({ url: publicUrl.replace("reg-", "missing-") })).json(),
    ).toBeNull();
    await withSuperAdminBypassTx(async (tx) => {
      expect(
        await tx.auditLog.count({
          where: {
            organizationId: orgId,
            actorId: adminId,
            action: "ORGANIZATION_SETTINGS_UPDATED",
          },
        }),
      ).toBe(1);
      await tx.organization.update({
        where: { id: orgId },
        data: { status: "SUSPENDED" },
      });
    });
    try {
      expect((await app.inject({ url: publicUrl })).json()).toBeNull();
    } finally {
      await withSuperAdminBypassTx((tx) =>
        tx.organization.update({
          where: { id: orgId },
          data: { status: "ACTIVE" },
        }),
      );
    }
  });

  it("requires super admin approval before a requested domain can be used", async () => {
    const url = "/api/v1/organizations/" + orgId + "/domains";
    const headers = { authorization: "Bearer " + adminToken };
    const superHeaders = { authorization: "Bearer " + saToken };
    const domain = orgId.slice(0, 8) + ".test";
    const submit = () =>
      app.inject({
        url,
        method: "POST",
        headers,
        payload: { domain: " " + domain.toUpperCase() + " " },
      });
    const signup = () =>
      app.inject({
        url: "/api/v1/auth/signup",
        method: "POST",
        remoteAddress: testIp,
        payload: {
          email: "person@" + domain,
          password,
          fullName: "Test Person",
        },
      });
    expect((await submit()).statusCode).toBe(200);
    expect((await submit()).statusCode).toBe(409);
    expect((await signup()).statusCode).toBe(403);
    const pending = (await app.inject({ url, headers })).json().pending[0];
    expect(pending.domain).toBe(domain);
    const approve = url + "/requests/" + pending.id + "/approve";
    expect(
      (await app.inject({ url: approve, method: "POST", headers })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: approve.replace(orgId, saOrgId),
          method: "POST",
          headers: superHeaders,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          url: approve,
          method: "POST",
          headers: superHeaders,
        })
      ).statusCode,
    ).toBe(200);
    const domains = (await app.inject({ url, headers })).json();
    expect(domains.pending).toHaveLength(0);
    expect(domains.approved[0].domain).toBe(domain);
    expect(
      (
        await app.inject({
          url: url + "/" + domains.approved[0].id,
          method: "DELETE",
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect((await signup()).statusCode).toBe(403);
    await withSuperAdminBypassTx(async (tx) => {
      expect(
        await tx.auditLog.count({
          where: {
            organizationId: orgId,
            actorId: saId,
            action: "ORGANIZATION_DOMAIN_APPROVED",
          },
        }),
      ).toBe(1);
    });
  });

  it("limits profile changes to authorized accounts and records the acting admin", async () => {
    const edit = (
      token: string,
      id: string,
      fields: Record<string, string> = {},
    ) =>
      app.inject({
        method: "PATCH",
        url: "/api/v1/users/" + id,
        headers: { authorization: "Bearer " + token },
        payload: {
          organizationId: orgId,
          fullName: "Edited Manager",
          ...fields,
        },
      });
    expect((await edit(adminToken, adminId)).statusCode).toBe(403);
    expect(
      (await edit(adminToken, saId, { organizationId: saOrgId })).statusCode,
    ).toBe(403);
    expect(
      (await edit(saToken, adminId, { role: "SUPER_ADMIN" })).statusCode,
    ).toBe(400);
    expect(
      (
        await edit(saToken, adminId, {
          email: "pending-" + orgId.slice(0, 8) + "@reg.test",
        })
      ).statusCode,
    ).toBe(409);
    expect((await edit(saToken, adminId)).statusCode).toBe(200);
    const entry = await withSuperAdminBypassTx((tx) =>
      tx.auditLog.findFirst({
        where: {
          organizationId: orgId,
          targetId: adminId,
          action: "USER_PROFILE_UPDATED",
        },
      }),
    );
    expect(entry?.actorId).toBe(saId);
  });

  it("rejects an incorrect super admin password", async () => {
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: testIp + "-wrong-password",
      payload: { email: saEmail, password: password + "wrong" },
    });
    expect(result.statusCode).toBe(401);
    expect(result.cookies).toHaveLength(0);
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
    expect((r1.json() as { id: string }).id).toBe(
      (r2.json() as { id: string }).id,
    );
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
      payload: {
        email: `overcap-${orgId.slice(0, 8)}@reg.test`,
        role: "EMPLOYEE",
      },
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

  it("edits only self-service fields and revokes exactly one rotated device", async () => {
    const base = "/api/v1/auth/";
    const headers = { authorization: "Bearer " + saToken };
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: "PATCH", url: base + "me", headers, payload });
    expect((await patch({ role: "EMPLOYEE" })).statusCode).toBe(400);
    expect(
      (
        await patch({
          fullName: "  Platform Owner  ",
          trainingAnnouncements: false,
        })
      ).json(),
    ).toMatchObject({
      fullName: "Platform Owner",
      trainingAnnouncements: false,
    });
    const second = await app.inject({
      url: base + "login",
      method: "POST",
      remoteAddress: testIp,
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/123" },
      payload: { email: saEmail, password },
    });
    const rotate = (cookie: string) =>
      app.inject({
        url: base + "refresh",
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        cookies: { lf_refresh: cookie },
      });
    const rotated = await rotate(second.cookies[0]!.value);
    const sessions = await app.inject({ url: base + "sessions", headers });
    expect(sessions.json()).toHaveLength(2);
    const device = sessions
      .json()
      .find((item: { current: boolean }) => !item.current);
    expect(device.device).toBe("Chrome on Windows");
    expect(Object.keys(device).sort()).toEqual([
      "current",
      "device",
      "id",
      "lastRefreshedAt",
    ]);
    const end = (token: string) =>
      app.inject({
        url: base + "sessions/" + device.id,
        method: "DELETE",
        headers: { authorization: "Bearer " + token },
      });
    expect((await end(adminToken)).statusCode).toBe(404);
    expect((await end(saToken)).statusCode).toBe(200);
    expect((await rotate(rotated.cookies[0]!.value)).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: base + "me",
          headers: { authorization: "Bearer " + rotated.json().accessToken },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ url: base + "sessions", headers })).json(),
    ).toHaveLength(1);
  });

  it("checks the current password and invalidates all sessions on change", async () => {
    const base = "/api/v1/auth/";
    const headers = { authorization: "Bearer " + saToken };
    const login = (pass: string) =>
      app.inject({
        method: "POST",
        url: base + "login",
        remoteAddress: testIp,
        payload: { email: saEmail, password: pass },
      });
    const other = await login(password);
    const newPassword = password + "2";
    const change = (currentPassword: string) =>
      app.inject({
        url: base + "change-password",
        method: "POST",
        headers,
        payload: { currentPassword, newPassword },
      });
    expect((await change("IncorrectPass")).statusCode).toBe(401);
    expect((await change(password)).statusCode).toBe(200);
    expect((await app.inject({ url: base + "me", headers })).statusCode).toBe(
      401,
    );
    expect(
      (
        await app.inject({
          url: base + "refresh",
          method: "POST",
          headers: { origin: "http://localhost:3000" },
          cookies: { lf_refresh: other.cookies[0]!.value },
        })
      ).statusCode,
    ).toBe(401);
    expect((await login(password)).statusCode).toBe(401);
    expect((await login(newPassword)).statusCode).toBe(200);
  });

  it("Rejects /auth/refresh missing Origin/Referer and preserves 429 rate-limit status", async () => {
    const noOriginRefresh = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
    });
    expect(noOriginRefresh.statusCode).toBe(403);
    expect(
      (noOriginRefresh.json() as { error: { code: string } }).error.code,
    ).toBe("CSRF_ORIGIN_MISSING");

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
