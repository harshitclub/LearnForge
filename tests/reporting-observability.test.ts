import { shutdown } from "./lifecycle.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, PINO_REDACT_PATHS } from "../src/app.js";
import { hashPassword, signAccessJwt } from "../src/infra/crypto.js";
import { withSuperAdminBypassTx } from "../src/infra/prisma.js";

describe("Reporting, AuditLog Isolation, Prometheus Cardinality, Pino Redaction & Graceful Drain", () => {
  const runId = randomUUID().slice(0, 8);
  const orgAId = randomUUID();
  const orgBId = randomUUID();
  const clientAdminAId = randomUUID();
  const employeeAId = randomUUID();

  let clientAdminAToken = "";
  const app = buildApp();

  beforeAll(async () => {
    const pwHash = await hashPassword("StrongPassword123!");
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.createMany({
        data: [
          {
            id: orgAId,
            name: "Org A D6",
            slug: `orga-d6-${runId}`,
            maxEmployees: 10,
          },
          {
            id: orgBId,
            name: "Org B D6",
            slug: `orgb-d6-${runId}`,
            maxEmployees: 10,
          },
        ],
      });

      await tx.user.createMany({
        data: [
          {
            id: clientAdminAId,
            organizationId: orgAId,
            email: `ca-a-d6-${runId}@orga.test`,
            fullName: "Client Admin A",
            passwordHash: pwHash,
            role: "CLIENT_ADMIN",
            status: "ACTIVE",
          },
          {
            id: employeeAId,
            organizationId: orgAId,
            email: `emp-a-d6-${runId}@orga.test`,
            fullName: "Employee A",
            passwordHash: pwHash,
            role: "EMPLOYEE",
            status: "ACTIVE",
          },
        ],
      });

      // Seed 3 AuditLog entries in Org A and 1 in Org B
      await tx.auditLog.createMany({
        data: [
          {
            organizationId: orgAId,
            actorId: clientAdminAId,
            action: "TEST_EVENT_1",
            targetType: "User",
            targetId: employeeAId,
          },
          {
            organizationId: orgAId,
            actorId: clientAdminAId,
            action: "TEST_EVENT_2",
            targetType: "User",
            targetId: employeeAId,
          },
          {
            organizationId: orgAId,
            actorId: clientAdminAId,
            action: "TEST_EVENT_3",
            targetType: "User",
            targetId: employeeAId,
          },
          {
            organizationId: orgBId,
            actorId: clientAdminAId,
            action: "ORG_B_SECRET_EVENT",
            targetType: "Organization",
            targetId: orgBId,
          },
        ],
      });
    });

    clientAdminAToken = signAccessJwt({
      sub: clientAdminAId,
      orgId: orgAId,
      role: "CLIENT_ADMIN",
      tv: 1,
    });
  });

  afterAll(async () => {
    await shutdown(app);
  });

  it("Enforces tenant isolation on org overview reporting and cursor-paginated AuditLog", async () => {
    const overviewRes = await app.inject({
      method: "GET",
      url: "/api/v1/reports/overview",
      headers: { authorization: `Bearer ${clientAdminAToken}` },
    });
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json().organizationId).toBe(orgAId);
    expect(overviewRes.json().seats.consumedSeats).toBe(1);

    // Cross-tenant report request blocked with 403
    const crossOrgRes = await app.inject({
      method: "GET",
      url: `/api/v1/reports/overview?organizationId=${orgBId}`,
      headers: { authorization: `Bearer ${clientAdminAToken}` },
    });
    expect(crossOrgRes.statusCode).toBe(403);

    // Cursor pagination over Org A audit logs (limit=2 -> 2 pages, never leaking Org B)
    const page1 = await app.inject({
      method: "GET",
      url: "/api/v1/reports/audit-logs?limit=2",
      headers: { authorization: `Bearer ${clientAdminAToken}` },
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().items).toHaveLength(2);
    expect(page1.json().nextCursor).toBeTruthy();

    const page2 = await app.inject({
      method: "GET",
      url: `/api/v1/reports/audit-logs?limit=2&cursor=${page1.json().nextCursor}`,
      headers: { authorization: `Bearer ${clientAdminAToken}` },
    });
    expect(page2.statusCode).toBe(200);
    const allActions = [
      ...page1.json().items.map((i: { action: string }) => i.action),
      ...page2.json().items.map((i: { action: string }) => i.action),
    ];
    expect(allActions).not.toContain("ORG_B_SECRET_EVENT");

    // Cross-tenant audit log request blocked with 403
    const crossAuditRes = await app.inject({
      method: "GET",
      url: `/api/v1/reports/audit-logs?organizationId=${orgBId}`,
      headers: { authorization: `Bearer ${clientAdminAToken}` },
    });
    expect(crossAuditRes.statusCode).toBe(403);
  });

  it("restricts learner reports and platform totals by organization and role", async () => {
    const request = (path: string, token = clientAdminAToken) =>
      app.inject({
        method: "GET",
        url: "/api/v1/reports/" + path,
        headers: { authorization: "Bearer " + token },
      });
    expect((await request("platform")).statusCode).toBe(403);
    expect((await request("organizations")).statusCode).toBe(403);
    expect(
      (await request("progress?organizationId=" + orgBId)).statusCode,
    ).toBe(403);
    expect(
      (
        await request(
          "progress?from=2026-05-01T00:00:00Z&until=2026-01-01T00:00:00Z",
        )
      ).statusCode,
    ).toBe(400);
    expect((await request("progress")).json()).toEqual({
      items: [],
      nextCursor: null,
    });
    const employee = signAccessJwt({
      sub: employeeAId,
      orgId: orgAId,
      role: "EMPLOYEE",
      tv: 1,
    });
    expect((await request("progress", employee)).statusCode).toBe(403);
  });

  it("Prometheus /metrics exposes outbox & progress-buffer gauges with bounded labels only", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
    });
    expect(res.statusCode).toBe(200);
    const body = res.body;

    expect(body).toContain("outbox_backlog_events");
    expect(body).toContain("progress_buffer_dirty_keys");
    expect(body).toContain("progress_buffer_oldest_dirty_age_seconds");
    expect(body).toContain("certificate_status_total");

    // Verify no high-cardinality labels
    expect(body).not.toMatch(/user_id=/);
    expect(body).not.toMatch(/organization_id=/);
    expect(body).not.toMatch(/request_id=/);
  });

  it("Pino redaction masks passwords, tokens, playbackUrl, and new passwords", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const logger = pino(
      {
        redact: { paths: PINO_REDACT_PATHS, censor: "[REDACTED]" },
      },
      stream,
    );

    logger.info({
      req: {
        headers: {
          authorization: "Bearer secret-jwt",
          cookie: "lf_refresh=abc",
        },
      },
      payload: {
        password: "SuperSecretPassword!",
        token: "raw-reset-token",
        playbackUrl: "https://minio/signed?sig=xyz",
        newPassword: "replacement-password",
      },
    });

    const output = chunks.join("");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("secret-jwt");
    expect(output).not.toContain("SuperSecretPassword!");
    expect(output).not.toContain("raw-reset-token");
    expect(output).not.toContain("https://minio/signed?sig=xyz");
    expect(output).not.toContain("replacement-password");
  });

  it("Graceful app.close() drains cleanly", async () => {
    const ephemeral = buildApp();
    const res = await ephemeral.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    await expect(ephemeral.close()).resolves.toBeUndefined();
  });
});
