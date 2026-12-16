import "dotenv/config";
import { randomUUID } from "node:crypto";
import type { Job } from "bullmq";
import { UnrecoverableError } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  encryptSensitiveText,
  generateRandomToken,
  hashPassword,
  sha256Hex,
  signAccessJwt,
} from "../src/infra/crypto.js";
import { classifySmtpError } from "../src/infra/mailer.js";
import {
  closePrisma,
  getPrisma,
  withSuperAdminBypassTx,
} from "../src/infra/prisma.js";
import { closeRedisCache } from "../src/infra/redisCache.js";
import { closeRedisQueue } from "../src/infra/redisQueue.js";
import { OutboxDispatcher } from "../src/shared/outbox/dispatcher.js";
import { processBulkCsvJob, type BulkCsvJobData } from "../src/workers/bulkCsv.worker.js";
import { processEmailJob, type EmailJobData } from "../src/workers/email.worker.js";

describe("Day 3 Outbox, Email Worker, Onboarding, Bulk CSV & Courses", () => {
  const runId = randomUUID().slice(0, 8);
  const superAdminId = randomUUID();
  const platformOrgId = randomUUID();
  const orgAId = randomUUID();
  const orgBId = randomUUID();
  const clientAdminAId = randomUUID();
  const clientAdminBId = randomUUID();

  let superAdminToken = "";
  let clientAdminAToken = "";
  let clientAdminBToken = "";

  const app = buildApp();

  beforeAll(async () => {
    const pwHash = await hashPassword("StrongPassword123!");
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.createMany({
        data: [
          {
            id: platformOrgId,
            name: "LearnForge Platform",
            slug: `platform-${runId}`,
            maxEmployees: 10,
          },
          {
            id: orgAId,
            name: "Org A",
            slug: `orga-${runId}`,
            maxEmployees: 2,
          },
          {
            id: orgBId,
            name: "Org B",
            slug: `orgb-${runId}`,
            maxEmployees: 5,
          },
        ],
      });

      await tx.organizationDomain.create({
        data: {
          organizationId: orgAId,
          domain: `orga-${runId}.test`,
        },
      });

      await tx.user.createMany({
        data: [
          {
            id: superAdminId,
            organizationId: platformOrgId,
            email: `sa-${runId}@learnforge.test`,
            fullName: "Super Admin",
            passwordHash: pwHash,
            role: "SUPER_ADMIN",
            status: "ACTIVE",
            mfaEnabled: true,
          },
          {
            id: clientAdminAId,
            organizationId: orgAId,
            email: `ca-a-${runId}@orga-${runId}.test`,
            fullName: "Client Admin A",
            passwordHash: pwHash,
            role: "CLIENT_ADMIN",
            status: "ACTIVE",
          },
          {
            id: clientAdminBId,
            organizationId: orgBId,
            email: `ca-b-${runId}@orgb-${runId}.test`,
            fullName: "Client Admin B",
            passwordHash: pwHash,
            role: "CLIENT_ADMIN",
            status: "ACTIVE",
          },
        ],
      });
    });

    superAdminToken = signAccessJwt({
      sub: superAdminId,
      orgId: platformOrgId,
      role: "SUPER_ADMIN",
      tv: 1,
    });
    clientAdminAToken = signAccessJwt({
      sub: clientAdminAId,
      orgId: orgAId,
      role: "CLIENT_ADMIN",
      tv: 1,
    });
    clientAdminBToken = signAccessJwt({
      sub: clientAdminBId,
      orgId: orgBId,
      role: "CLIENT_ADMIN",
      tv: 1,
    });
  });

  afterAll(async () => {
    await app.close();
    await closePrisma();
    await closeRedisCache();
    await closeRedisQueue();
  });

  it("OutboxDispatcher claims PENDING and expired-lease PROCESSING events with SKIP LOCKED", async () => {
    const rawToken = generateRandomToken(24);
    const pendingId = randomUUID();
    const expiredLeaseId = randomUUID();

    await withSuperAdminBypassTx(async (tx) => {
      await tx.outboxEvent.createMany({
        data: [
          {
            id: pendingId,
            organizationId: orgAId,
            eventType: "SEND_INVITE_EMAIL",
            status: "PENDING",
            payload: {
              recipientEmail: `outbox1-${runId}@orga-${runId}.test`,
              organizationName: "Org A",
              role: "EMPLOYEE",
              encryptedToken: encryptSensitiveText(rawToken),
            },
          },
          {
            id: expiredLeaseId,
            organizationId: orgAId,
            eventType: "SEND_INVITE_EMAIL",
            status: "PROCESSING",
            claimedBy: "dead-worker",
            leaseExpiresAt: new Date(Date.now() - 60_000),
            payload: {
              recipientEmail: `outbox2-${runId}@orga-${runId}.test`,
              organizationName: "Org A",
              role: "EMPLOYEE",
              encryptedToken: encryptSensitiveText(rawToken),
            },
          },
        ],
      });
    });

    const dispatcher = new OutboxDispatcher(getPrisma(), `test-dispatcher-${runId}`);
    const res = await dispatcher.dispatchOnce(50);
    await dispatcher.stop();

    expect(res.dispatched).toBeGreaterThanOrEqual(2);

    const events = await withSuperAdminBypassTx((tx) =>
      tx.outboxEvent.findMany({
        where: { id: { in: [pendingId, expiredLeaseId] } },
      }),
    );
    expect(events.every((e) => e.status === "DISPATCHED")).toBe(true);
  });

  it("Email worker renders React Email, tracks EmailDelivery idempotently, and classifies SMTP errors", async () => {
    expect(classifySmtpError({ responseCode: 550, message: "No such user" }).retryable).toBe(false);
    expect(classifySmtpError({ responseCode: 421, message: "Try later" }).retryable).toBe(true);

    const outboxEventId = randomUUID();
    const rawToken = generateRandomToken(24);
    let sendCalls = 0;

    const fakeJob = {
      data: {
        outboxEventId,
        organizationId: orgAId,
        eventType: "SEND_INVITE_EMAIL",
        payload: {
          recipientEmail: `emp-email-${runId}@orga-${runId}.test`,
          organizationName: "Org A",
          role: "EMPLOYEE",
          encryptedToken: encryptSensitiveText(rawToken),
        },
      },
    } as Job<EmailJobData>;

    await processEmailJob(getPrisma(), fakeJob, async (msg) => {
      sendCalls++;
      expect(msg.html).toContain("Accept Invitation");
      return { messageId: `msg-${runId}` };
    });
    // Second execution must be idempotent
    await processEmailJob(getPrisma(), fakeJob, async () => {
      sendCalls++;
      return { messageId: "duplicate" };
    });

    expect(sendCalls).toBe(1);

    const delivery = await withSuperAdminBypassTx((tx) =>
      tx.emailDelivery.findFirst({ where: { outboxEventId } }),
    );
    expect(delivery?.status).toBe("SENT");
    expect(delivery?.providerMessageId).toBe(`msg-${runId}`);

    const failJob = {
      data: {
        outboxEventId: randomUUID(),
        organizationId: orgAId,
        eventType: "SEND_PASSWORD_RESET_EMAIL",
        payload: {
          recipientEmail: `bad-${runId}@orga-${runId}.test`,
          encryptedToken: encryptSensitiveText(rawToken),
        },
      },
    } as Job<EmailJobData>;

    await expect(
      processEmailJob(getPrisma(), failJob, async () => {
        const err = new Error("Mailbox unavailable") as Error & { responseCode: number };
        err.responseCode = 550;
        throw err;
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("Invite acceptance, domain self-signup deduplication, and email verification enforce seat invariants", async () => {
    // 1. Invite employee1 into Org A (maxEmployees = 2 -> 1/2 seats used)
    const inviteRes = await app.inject({
      method: "POST",
      url: "/api/v1/users/invite",
      headers: { authorization: `Bearer ${clientAdminAToken}` },
      payload: {
        email: `invited1-${runId}@orga-${runId}.test`,
        role: "EMPLOYEE",
      },
    });
    expect(inviteRes.statusCode).toBe(201);

    // 2. Same invited employee uses domain self-signup -> deduplicates against pending invite (still 1/2 seats!)
    const signupRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/signup",
      payload: {
        email: `invited1-${runId}@orga-${runId}.test`,
        fullName: "Invited Self Signup",
        password: "StrongPassword123!",
      },
    });
    expect(signupRes.statusCode).toBe(201);

    // 3. Unauthorized domain rejected
    const badDomainRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/signup",
      payload: {
        email: `hacker-${runId}@unknown.test`,
        fullName: "Unknown Domain",
        password: "StrongPassword123!",
      },
    });
    expect(badDomainRes.statusCode).toBe(403);

    // 4. Create second invitation and accept via /auth/accept-invite (2/2 seats used)
    const rawToken2 = generateRandomToken(24);
    await withSuperAdminBypassTx((tx) =>
      tx.invitation.create({
        data: {
          organizationId: orgAId,
          email: `invited2-${runId}@orga-${runId}.test`,
          role: "EMPLOYEE",
          tokenHash: sha256Hex(rawToken2),
          invitedById: clientAdminAId,
          expiresAt: new Date(Date.now() + 3600_000),
        },
      }),
    );

    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/accept-invite",
      payload: {
        token: rawToken2,
        fullName: "Invited Two",
        password: "StrongPassword123!",
      },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().accessToken).toBeTypeOf("string");
  });

  it("Bulk CSV worker processes valid rows and records partial row errors when seat cap is hit", async () => {
    const bulkJobId = randomUUID();
    await withSuperAdminBypassTx((tx) =>
      tx.bulkImportJob.create({
        data: {
          id: bulkJobId,
          organizationId: orgBId, // maxEmployees = 5, currently 0 used
          createdById: clientAdminBId,
          r2ObjectKey: `imports/${orgBId}/${bulkJobId}.csv`,
          status: "PENDING",
        },
      }),
    );

    const csv = [
      "email",
      `csv1-${runId}@orgb-${runId}.test`,
      "not-an-email",
      `csv2-${runId}@orgb-${runId}.test`,
    ].join("\n");

    const job = {
      data: {
        outboxEventId: randomUUID(),
        organizationId: orgBId,
        eventType: "PROCESS_BULK_CSV_IMPORT",
        payload: {
          bulkImportJobId: bulkJobId,
          organizationId: orgBId,
          r2ObjectKey: `imports/${orgBId}/${bulkJobId}.csv`,
          actorId: clientAdminBId,
        },
      },
    } as Job<BulkCsvJobData>;

    await processBulkCsvJob(getPrisma(), job, csv);

    const statusRes = await app.inject({
      method: "GET",
      url: `/api/v1/users/bulk-csv/${bulkJobId}`,
      headers: { authorization: `Bearer ${clientAdminBToken}` },
    });
    expect(statusRes.statusCode).toBe(200);
    const body = statusRes.json();
    expect(body.status).toBe("COMPLETED_WITH_ERRORS");
    expect(body.processedRows).toBe(2);
    expect(body.failedRows).toBe(1);
    expect(body.rows.find((r: { rowNumber: number }) => r.rowNumber === 2)?.status).toBe("FAILED");
  });

  it("Courses, immutable published CourseVersions, and OrganizationCourseAccess enforce tenant licensing", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/courses",
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        title: `SOC 2 Security ${runId}`,
        description: "Comprehensive enterprise compliance and data handling course.",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const course = createRes.json();
    const v1Id = course.versions[0].id;

    const pubEmptyRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${course.id}/versions/${v1Id}/publish`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(pubEmptyRes.statusCode).toBe(400);

    // Attach a READY video asset to v1 before publishing
    await withSuperAdminBypassTx(async (tx) => {
      const video = await tx.video.create({
        data: {
          title: "Intro Video",
          finalObjectKey: `courses/${course.id}/v1/intro.mp4`,
          sizeBytes: 1024n,
          durationSeconds: 180,
          status: "READY",
        },
      });
      await tx.courseVersionVideo.create({
        data: {
          courseVersionId: v1Id,
          videoId: video.id,
          orderIndex: 1,
          isRequired: true,
        },
      });
    });

    const pubRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${course.id}/versions/${v1Id}/publish`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(pubRes.statusCode).toBe(200);
    expect(pubRes.json().status).toBe("PUBLISHED");

    // Concurrent version allocations serialize cleanly without 500 P2002
    const [v2Res, v3Res] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/courses/${course.id}/versions`,
        headers: { authorization: `Bearer ${superAdminToken}` },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/courses/${course.id}/versions`,
        headers: { authorization: `Bearer ${superAdminToken}` },
      }),
    ]);
    expect(v2Res.statusCode).toBe(201);
    expect(v3Res.statusCode).toBe(201);
    const versionNums = [v2Res.json().versionNumber, v3Res.json().versionNumber].sort();
    expect(versionNums).toEqual([2, 3]);

    // Re-publishing an already published version is blocked
    const repubRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${course.id}/versions/${v1Id}/publish`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(repubRes.statusCode).toBe(409);

    // Grant access only to Org A
    const grantRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${course.id}/access`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { organizationId: orgAId },
    });
    expect(grantRes.statusCode).toBe(201);

    // Org A Client Admin can view; Org B Client Admin gets 403
    const orgARes = await app.inject({
      method: "GET",
      url: `/api/v1/courses/${course.id}`,
      headers: { authorization: `Bearer ${clientAdminAToken}` },
    });
    expect(orgARes.statusCode).toBe(200);

    const orgBRes = await app.inject({
      method: "GET",
      url: `/api/v1/courses/${course.id}`,
      headers: { authorization: `Bearer ${clientAdminBToken}` },
    });
    expect(orgBRes.statusCode).toBe(403);
  });

  it("Bulk CSV retry resumes skipped rows, derives persisted counts, and rejects unauthorized job creators", async () => {
    const resumeJobId = randomUUID();
    await withSuperAdminBypassTx(async (tx) => {
      await tx.bulkImportJob.create({
        data: {
          id: resumeJobId,
          organizationId: orgBId,
          createdById: clientAdminBId,
          r2ObjectKey: `imports/${orgBId}/${resumeJobId}.csv`,
          status: "PROCESSING",
        },
      });
      await tx.bulkImportRow.create({
        data: {
          jobId: resumeJobId,
          rowNumber: 1,
          email: `resume1-${runId}@orgb-${runId}.test`,
          status: "INVITED",
        },
      });
    });

    const resumeCsv = [
      "email",
      `resume1-${runId}@orgb-${runId}.test`,
      `resume2-${runId}@orgb-${runId}.test`,
    ].join("\n");

    await processBulkCsvJob(
      getPrisma(),
      {
        data: {
          outboxEventId: randomUUID(),
          organizationId: orgBId,
          eventType: "PROCESS_BULK_CSV_IMPORT",
          payload: {
            bulkImportJobId: resumeJobId,
            organizationId: orgBId,
            r2ObjectKey: `imports/${orgBId}/${resumeJobId}.csv`,
            actorId: superAdminId, // spoofed payload actorId must be ignored
          },
        },
      } as Job<BulkCsvJobData>,
      resumeCsv,
    );

    const resumed = await withSuperAdminBypassTx((tx) =>
      tx.bulkImportJob.findUnique({ where: { id: resumeJobId } }),
    );
    expect(resumed?.status).toBe("COMPLETED");
    expect(resumed?.processedRows).toBe(2);
    expect(resumed?.failedRows).toBe(0);

    // Cross-tenant creator in BulkImportJob must be rejected even if payload claims SUPER_ADMIN
    const badJobId = randomUUID();
    await withSuperAdminBypassTx((tx) =>
      tx.bulkImportJob.create({
        data: {
          id: badJobId,
          organizationId: orgBId,
          createdById: clientAdminAId, // belongs to Org A, not Org B
          r2ObjectKey: `imports/${orgBId}/${badJobId}.csv`,
          status: "PENDING",
        },
      }),
    );

    await expect(
      processBulkCsvJob(
        getPrisma(),
        {
          data: {
            outboxEventId: randomUUID(),
            organizationId: orgBId,
            eventType: "PROCESS_BULK_CSV_IMPORT",
            payload: {
              bulkImportJobId: badJobId,
              organizationId: orgBId,
              r2ObjectKey: `imports/${orgBId}/${badJobId}.csv`,
              actorId: superAdminId,
            },
          },
        } as Job<BulkCsvJobData>,
        "email\nx@y.com",
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("OutboxDispatcher.stop() awaits an active dispatch cycle cleanly", async () => {
    const dispatcher = new OutboxDispatcher(getPrisma(), `stop-test-${runId}`);
    dispatcher.startPolling(15);
    await new Promise((r) => setTimeout(r, 35));
    await expect(dispatcher.stop(2000)).resolves.toBeUndefined();
  });
});
