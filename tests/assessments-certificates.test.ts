import { shutdown } from "./lifecycle.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import type { Job } from "bullmq";
import * as storage from "../src/infra/storage.js";
import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, signAccessJwt } from "../src/infra/crypto.js";
import { getPrisma, withSuperAdminBypassTx } from "../src/infra/prisma.js";
import { headStorageObject } from "../src/infra/storage.js";
import {
  processCertificateJob,
  type CertificateJobData,
} from "../src/workers/certificate.worker.js";

describe("Assessments, Grading, Certificates, PDF+QR Worker & Public Verification", () => {
  const runId = randomUUID().slice(0, 8);
  const platformOrgId = randomUUID();
  const orgId = randomUUID();
  const superAdminId = randomUUID();
  const learnerFailId = randomUUID();
  const learnerPassId = randomUUID();

  let superAdminToken = "";
  let learnerFailToken = "";
  let learnerPassToken = "";

  let courseId = "";
  let versionId = "";
  let videoId = "";
  let q1Id = "";
  let q1CorrectOptId = "";
  let q1WrongOptId = "";

  const app = buildApp();

  beforeAll(async () => {
    const pwHash = await hashPassword("StrongPassword123!");
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.createMany({
        data: [
          {
            id: platformOrgId,
            name: "Platform D5",
            slug: `plat-d5-${runId}`,
            maxEmployees: 10,
          },
          {
            id: orgId,
            name: "Acme Day5",
            slug: `acme-d5-${runId}`,
            maxEmployees: 10,
          },
        ],
      });

      await tx.user.createMany({
        data: [
          {
            id: superAdminId,
            organizationId: platformOrgId,
            email: `sa-d5-${runId}@learnforge.test`,
            fullName: "Super Admin",
            passwordHash: pwHash,
            role: "SUPER_ADMIN",
            status: "ACTIVE",
          },
          {
            id: learnerFailId,
            organizationId: orgId,
            email: `fail-d5-${runId}@acme.test`,
            fullName: "Learner Fail",
            passwordHash: pwHash,
            role: "EMPLOYEE",
            status: "ACTIVE",
          },
          {
            id: learnerPassId,
            organizationId: orgId,
            email: `pass-d5-${runId}@acme.test`,
            fullName: "Learner Pass",
            passwordHash: pwHash,
            role: "EMPLOYEE",
            status: "ACTIVE",
          },
        ],
      });

      const video = await tx.video.create({
        data: {
          title: "Compliance Lesson",
          finalObjectKey: `videos/d5-${runId}/lesson.mp4`,
          sizeBytes: 2048n,
          durationSeconds: 100,
          status: "READY",
        },
      });
      videoId = video.id;

      const course = await tx.course.create({
        data: {
          title: `SOC 2 Assessment ${runId}`,
          description: "Assessment & Certificate verification test course.",
          status: "ACTIVE",
          versions: {
            create: {
              versionNumber: 1,
              status: "DRAFT",
              videos: {
                create: {
                  videoId: video.id,
                  orderIndex: 1,
                  isRequired: true,
                },
              },
            },
          },
          accesses: {
            create: { organizationId: orgId },
          },
        },
        include: { versions: true },
      });
      courseId = course.id;
      versionId = course.versions[0]!.id;

      await tx.courseEnrollment.createMany({
        data: [
          {
            organizationId: orgId,
            userId: learnerFailId,
            courseId,
            courseVersionId: versionId,
            status: "ACTIVE",
          },
          {
            organizationId: orgId,
            userId: learnerPassId,
            courseId,
            courseVersionId: versionId,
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
    learnerFailToken = signAccessJwt({
      sub: learnerFailId,
      orgId,
      role: "EMPLOYEE",
      tv: 1,
    });
    learnerPassToken = signAccessJwt({
      sub: learnerPassId,
      orgId,
      role: "EMPLOYEE",
      tv: 1,
    });

    // Create and publish assessment (maxAttempts: 2, passingScorePercent: 80)
    const saveRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${courseId}/versions/${versionId}/assessment`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        passingScorePercent: 80,
        maxAttempts: 2,
        timeLimitMinutes: 30,
        questions: [
          {
            orderIndex: 1,
            prompt: "Which principle enforces minimal required permissions?",
            options: [
              { label: "Least Privilege", isCorrect: true },
              { label: "Shared Admin Root", isCorrect: false },
            ],
          },
        ],
      },
    });
    expect(saveRes.statusCode).toBe(201);

    const pubRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${courseId}/versions/${versionId}/assessment/publish`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(pubRes.statusCode).toBe(200);
    const release = await app.inject({
      method: "POST",
      url:
        "/api/v1/courses/" + courseId + "/versions/" + versionId + "/publish",
      headers: { authorization: "Bearer " + superAdminToken },
    });
    expect(release.statusCode, release.body).toBe(200);

    const q = await withSuperAdminBypassTx((tx) =>
      tx.question.findFirstOrThrow({
        where: { assessmentVersion: { courseVersionId: versionId } },
        include: { options: true },
      }),
    );
    q1Id = q.id;
    q1CorrectOptId = q.options.find((o) => o.isCorrect)!.id;
    q1WrongOptId = q.options.find((o) => !o.isCorrect)!.id;
  });

  afterAll(async () => {
    await shutdown(app);
  });

  it("Blocks assessment start before playlist completion, then enforces simultaneous start & maxAttempts", async () => {
    // 1. Playlist incomplete -> 403 PLAYLIST_INCOMPLETE
    const blockedRes = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/assessments/start`,
      headers: { authorization: `Bearer ${learnerFailToken}` },
    });
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.json().error.code).toBe("PLAYLIST_INCOMPLETE");

    // Mark video completed in PostgreSQL
    await withSuperAdminBypassTx((tx) =>
      tx.videoProgress.create({
        data: {
          organizationId: orgId,
          userId: learnerFailId,
          courseVersionId: versionId,
          videoId,
          uniqueWatchedSecs: 95,
          isCompleted: true,
          completedAt: new Date(),
        },
      }),
    );

    // 2. Simultaneous start -> 1 succeeds (201), 1 conflicts (409)
    const [s1, s2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/learn/courses/${courseId}/assessments/start`,
        headers: { authorization: `Bearer ${learnerFailToken}` },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/learn/courses/${courseId}/assessments/start`,
        headers: { authorization: `Bearer ${learnerFailToken}` },
      }),
    ]);
    expect([s1.statusCode, s2.statusCode].sort()).toEqual([201, 409]);

    const attempt1Id = (s1.statusCode === 201 ? s1 : s2).json().attemptId;

    const recover = (token: string) =>
      app.inject({
        method: "GET",
        url: "/api/v1/learn/assessments/attempts/" + attempt1Id,
        headers: { authorization: "Bearer " + token },
      });
    const active = await recover(learnerFailToken);
    expect(active.statusCode).toBe(200);
    expect(active.json().questions.length).toBeGreaterThan(0);
    expect(active.body).not.toContain("isCorrect");
    expect((await recover(learnerPassToken)).statusCode).toBe(404);

    // Fail attempt 1
    const sub1 = await app.inject({
      method: "POST",
      url: `/api/v1/learn/assessments/attempts/${attempt1Id}/submit`,
      headers: { authorization: `Bearer ${learnerFailToken}` },
      payload: { answers: [{ questionId: q1Id, optionId: q1WrongOptId }] },
    });
    expect(sub1.statusCode).toBe(200);
    expect(sub1.json().passed).toBe(false);
    const review = (token: string) =>
      app.inject({
        url: "/api/v1/submissions/" + attempt1Id + "?organizationId=" + orgId,
        headers: { authorization: "Bearer " + token },
      });
    expect((await review(superAdminToken)).json()).toMatchObject({
      questions: [{ correct: false, selected: "Shared Admin Root", points: 1 }],
    });
    expect((await review(learnerFailToken)).statusCode).toBe(403);
    expect(sub1.json().certificateId).toBeNull();
    const graded = await recover(learnerFailToken);
    expect(graded.json().questions).toEqual([]);
    expect(graded.json().attempts[0]).toMatchObject({
      status: "SUBMITTED",
      passed: false,
    });
    expect(graded.body).not.toContain("correctOptionId");

    // Start and fail attempt 2
    const s3 = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/assessments/start`,
      headers: { authorization: `Bearer ${learnerFailToken}` },
    });
    expect(s3.statusCode).toBe(201);
    await app.inject({
      method: "POST",
      url: `/api/v1/learn/assessments/attempts/${s3.json().attemptId}/submit`,
      headers: { authorization: `Bearer ${learnerFailToken}` },
      payload: { answers: [{ questionId: q1Id, optionId: q1WrongOptId }] },
    });

    // Attempt 3 -> 403 MAX_ATTEMPTS_EXCEEDED
    const s4 = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/assessments/start`,
      headers: { authorization: `Bearer ${learnerFailToken}` },
    });
    expect(s4.statusCode).toBe(403);
    expect(s4.json().error.code).toBe("MAX_ATTEMPTS_EXCEEDED");
  });

  it("Grades passing submission, prevents duplicate submit, generates PDF+QR with lease recovery, supports regeneration, and blocks revoked restoration", async () => {
    await withSuperAdminBypassTx((tx) =>
      tx.videoProgress.create({
        data: {
          organizationId: orgId,
          userId: learnerPassId,
          courseVersionId: versionId,
          videoId,
          uniqueWatchedSecs: 95,
          isCompleted: true,
          completedAt: new Date(),
        },
      }),
    );

    const startRes = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/assessments/start`,
      headers: { authorization: `Bearer ${learnerPassToken}` },
    });
    expect(startRes.statusCode).toBe(201);
    const attemptId = startRes.json().attemptId;

    for (const answers of [
      [{ questionId: q1Id, optionId: randomUUID() }],
      Array(2).fill({ questionId: q1Id, optionId: q1CorrectOptId }),
    ]) {
      const invalid = await app.inject({
        method: "POST",
        url: "/api/v1/learn/assessments/attempts/" + attemptId + "/submit",
        headers: { authorization: "Bearer " + learnerPassToken },
        payload: { answers },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe("INVALID_ANSWERS");
    }
    // Expiring the license mid-attempt must block grading without consuming the submission.
    const term = (expiresAt: Date | null) =>
      withSuperAdminBypassTx((tx) =>
        tx.organizationCourseAccess.updateMany({
          where: { organizationId: orgId, courseId },
          data: { expiresAt },
        }),
      );
    await term(new Date(Date.now() - 1000));
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/learn/assessments/attempts/" + attemptId + "/submit",
      headers: { authorization: "Bearer " + learnerPassToken },
      payload: { answers: [{ questionId: q1Id, optionId: q1CorrectOptId }] },
    });
    expect(denied.statusCode).toBe(403);
    await term(null);
    // Simultaneous submit -> 1 succeeds (200), 1 conflicts (409)
    const [sub1, sub2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/learn/assessments/attempts/${attemptId}/submit`,
        headers: { authorization: `Bearer ${learnerPassToken}` },
        payload: { answers: [{ questionId: q1Id, optionId: q1CorrectOptId }] },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/learn/assessments/attempts/${attemptId}/submit`,
        headers: { authorization: `Bearer ${learnerPassToken}` },
        payload: { answers: [{ questionId: q1Id, optionId: q1CorrectOptId }] },
      }),
    ]);
    expect([sub1.statusCode, sub2.statusCode].sort()).toEqual([200, 409]);

    const passBody = (sub1.statusCode === 200 ? sub1 : sub2).json();
    expect(passBody.passed).toBe(true);
    expect(passBody.scorePercent).toBe(100);
    const certId = passBody.certificateId as string;
    const foreign = await app.inject({
      method: "GET",
      url: "/api/v1/learn/certificates?id=" + certId,
      headers: { authorization: "Bearer " + learnerFailToken },
    });
    expect(foreign.json()).toEqual([]);
    const verificationCode = passBody.verificationCode as string;

    // Simulate crashed worker with expired lease before running processCertificateJob
    await withSuperAdminBypassTx((tx) =>
      tx.certificate.update({
        where: { id: certId },
        data: {
          status: "GENERATING",
          generationLeaseExp: new Date(Date.now() - 30_000),
        },
      }),
    );

    const certJob = {
      data: {
        outboxEventId: randomUUID(),
        organizationId: orgId,
        eventType: "GENERATE_CERTIFICATE_PDF",
        payload: { certificateId: certId, organizationId: orgId },
      },
    } as Job<CertificateJobData>;

    const failedUpload = vi
      .spyOn(storage, "putStorageObject")
      .mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(processCertificateJob(getPrisma(), certJob)).rejects.toThrow(
      "storage unavailable",
    );
    failedUpload.mockRestore();
    const failed = await withSuperAdminBypassTx((tx) =>
      tx.certificate.findUniqueOrThrow({ where: { id: certId } }),
    );
    expect(failed.status).toBe("FAILED");
    expect(failed.generationLeaseExp).toBeNull();
    const genRes = await processCertificateJob(getPrisma(), certJob);
    expect(genRes.status).toBe("ISSUED");
    expect(genRes.pdfObjectKey).toBeTruthy();

    const head = await headStorageObject(genRes.pdfObjectKey!);
    expect(Number(head.ContentLength ?? 0)).toBeGreaterThan(500);

    // Public verification endpoint returns ISSUED without leaking user email
    const verifyRes = await app.inject({
      method: "GET",
      url: `/api/v1/certificates/verify/${verificationCode}`,
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().status).toBe("ISSUED");
    expect(verifyRes.json().recipientName).toBe("Learner Pass");
    expect((verifyRes.json() as Record<string, unknown>).email).toBeUndefined();

    // Regenerate retaining id & verificationCode
    const regenRes = await app.inject({
      method: "POST",
      url: `/api/v1/certificates/${certId}/regenerate`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        recipientName: "Learner Pass Updated",
        reason: "Legal name correction",
      },
    });
    expect(regenRes.statusCode).toBe(200);
    expect(regenRes.json().id).toBe(certId);
    expect(regenRes.json().verificationCode).toBe(verificationCode);
    expect(regenRes.json().regenerationCount).toBe(1);

    const stale = await processCertificateJob(getPrisma(), certJob);
    expect(stale.status).toBe("PENDING_GENERATION");
    certJob.data.payload.regenerationCount = 1;
    const regenerated = await processCertificateJob(getPrisma(), certJob);
    expect(regenerated.pdfObjectKey).toContain("/v2.pdf");
    expect(regenerated.pdfObjectKey).not.toBe(genRes.pdfObjectKey);
    const course = await app.inject({
      method: "GET",
      url: "/api/v1/learn/courses/" + courseId,
      headers: { authorization: "Bearer " + learnerPassToken },
    });
    expect(course.json().status).toBe("COMPLETED");
    const summary = await app.inject({
      method: "GET",
      url: "/api/v1/reports/overview?organizationId=" + orgId,
      headers: { authorization: "Bearer " + superAdminToken },
    });
    expect(summary.json()).toMatchObject({
      enrollments: {
        active: 1,
        completed: 1,
        revoked: 0,
        completionRatePercent: 50,
      },
      assessments: { totalSubmitted: 3, passed: 1, passRatePercent: 33 },
      certificates: { issued: 1 },
      courseBreakdown: [
        { courseId, enrolledCount: 2, completedCount: 1, revokedCount: 0 },
      ],
    });
    const report = await app.inject({
      method: "GET",
      url:
        "/api/v1/reports/progress?organizationId=" +
        orgId +
        "&courseId=" +
        courseId +
        "&status=COMPLETED",
      headers: { authorization: "Bearer " + superAdminToken },
    });
    expect(report.statusCode).toBe(200);
    expect(report.json().items).toMatchObject([
      {
        status: "COMPLETED",
        submitted: 1,
        bestScore: passBody.scorePercent,
        finished: 1,
      },
    ]);
    const dashboard = await app.inject({
      method: "GET",
      url: "/api/v1/learn/overview",
      headers: { authorization: "Bearer " + learnerPassToken },
    });
    expect(dashboard.json()).toMatchObject({
      completed: 1,
      active: 0,
      issued: 1,
    });
    const totals = await app.inject({
      method: "GET",
      url: "/api/v1/reports/platform",
      headers: { authorization: "Bearer " + superAdminToken },
    });
    expect(totals.json().completed).toBeGreaterThanOrEqual(1);
    const repeated = await app.inject({
      method: "POST",
      url: "/api/v1/enrollments",
      headers: { authorization: "Bearer " + superAdminToken },
      payload: { organizationId: orgId, userId: learnerPassId, courseId },
    });
    expect(repeated.json().status).toBe("COMPLETED");
    const replay = await app.inject({
      method: "POST",
      url:
        "/api/v1/learn/courses/" +
        courseId +
        "/videos/" +
        videoId +
        "/playback-sessions",
      headers: { authorization: "Bearer " + learnerPassToken },
    });
    expect(replay.statusCode).toBe(201);
    const notices = await withSuperAdminBypassTx((tx) =>
      tx.outboxEvent.count({
        where: { organizationId: orgId, eventType: "SEND_CERTIFICATE_EMAIL" },
      }),
    );
    expect(notices).toBe(2);
    // Revoke certificate -> worker & regeneration cannot restore REVOKED
    const revokeRes = await app.inject({
      method: "POST",
      url: `/api/v1/certificates/${certId}/revoke`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { reason: "Compliance audit revocation" },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().status).toBe("REVOKED");

    const workerAfterRevoke = await processCertificateJob(getPrisma(), certJob);
    expect(workerAfterRevoke.status).toBe("REVOKED");

    const regenAfterRevoke = await app.inject({
      method: "POST",
      url: `/api/v1/certificates/${certId}/regenerate`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { recipientName: "Should Fail" },
    });
    expect(regenAfterRevoke.statusCode).toBe(409);
  });
});
