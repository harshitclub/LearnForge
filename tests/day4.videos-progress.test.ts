import "dotenv/config";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, signAccessJwt } from "../src/infra/crypto.js";
import {
  closePrisma,
  getPrisma,
  withSuperAdminBypassTx,
} from "../src/infra/prisma.js";
import { closeRedisCache } from "../src/infra/redisCache.js";
import { closeRedisQueue } from "../src/infra/redisQueue.js";
import { headStorageObject, putStorageObject } from "../src/infra/storage.js";
import { recordHeartbeat } from "../src/modules/progress/progress.service.js";
import { flushDirtyProgressBatch } from "../src/workers/progressFlush.worker.js";

describe("Day 4 Video Uploads, Enrollments, Sequential Playback & Redis Write-Behind Progress", () => {
  const runId = randomUUID().slice(0, 8);
  const platformOrgId = randomUUID();
  const orgId = randomUUID();
  const superAdminId = randomUUID();
  const employeeId = randomUUID();

  let superAdminToken = "";
  let employeeToken = "";
  let courseId = "";
  let versionId = "";
  let video1Id = "";
  let video2Id = "";

  const app = buildApp();

  beforeAll(async () => {
    const pwHash = await hashPassword("StrongPassword123!");
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.createMany({
        data: [
          {
            id: platformOrgId,
            name: "Platform",
            slug: `plat-d4-${runId}`,
            maxEmployees: 10,
          },
          {
            id: orgId,
            name: "Acme Day4",
            slug: `acme-d4-${runId}`,
            maxEmployees: 10,
          },
        ],
      });

      await tx.user.createMany({
        data: [
          {
            id: superAdminId,
            organizationId: platformOrgId,
            email: `sa-d4-${runId}@learnforge.test`,
            fullName: "Super Admin",
            passwordHash: pwHash,
            role: "SUPER_ADMIN",
            status: "ACTIVE",
            mfaEnabled: true,
          },
          {
            id: employeeId,
            organizationId: orgId,
            email: `emp-d4-${runId}@acme.test`,
            fullName: "Learner Day4",
            passwordHash: pwHash,
            role: "EMPLOYEE",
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
    employeeToken = signAccessJwt({
      sub: employeeId,
      orgId,
      role: "EMPLOYEE",
      tv: 1,
    });
  });

  afterAll(async () => {
    await app.close();
    await closePrisma();
    await closeRedisCache();
    await closeRedisQueue();
  });

  it("Rejects and cleans up invalid MP4 upload, then confirms valid MP4 uploads", async () => {
    // 1. Invalid MP4 (bad header bytes)
    const badInit = await app.inject({
      method: "POST",
      url: "/api/v1/videos/uploads/init",
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        title: "Corrupt File",
        contentType: "video/mp4",
        expectedBytes: 16,
        durationSeconds: 100,
      },
    });
    expect(badInit.statusCode).toBe(201);
    const badData = badInit.json();

    await putStorageObject({
      key: badData.stagingObjectKey,
      body: Buffer.from("NOT_AN_MP4_FILE!"),
      contentType: "video/mp4",
    });

    const badConfirm = await app.inject({
      method: "POST",
      url: `/api/v1/videos/${badData.videoId}/uploads/confirm`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {},
    });
    expect(badConfirm.statusCode).toBe(400);
    await expect(headStorageObject(badData.stagingObjectKey)).rejects.toBeTruthy();

    // 2. Valid MP4 files (ftyp box at bytes 4..7)
    const validMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
      Buffer.from("mp42\x00\x00\x00\x00mp42isom"),
    ]);

    for (const [idx, title] of ["Lesson 1", "Lesson 2"].entries()) {
      const initRes = await app.inject({
        method: "POST",
        url: "/api/v1/videos/uploads/init",
        headers: { authorization: `Bearer ${superAdminToken}` },
        payload: {
          title,
          contentType: "video/mp4",
          expectedBytes: validMp4.length,
          durationSeconds: 100,
        },
      });
      expect(initRes.statusCode).toBe(201);
      const initBody = initRes.json();

      await putStorageObject({
        key: initBody.stagingObjectKey,
        body: validMp4,
        contentType: "video/mp4",
      });

      const confirmRes = await app.inject({
        method: "POST",
        url: `/api/v1/videos/${initBody.videoId}/uploads/confirm`,
        headers: { authorization: `Bearer ${superAdminToken}` },
        payload: { durationSeconds: 100 },
      });
      expect(confirmRes.statusCode).toBe(200);
      expect(confirmRes.json().status).toBe("READY");

      if (idx === 0) video1Id = initBody.videoId;
      else video2Id = initBody.videoId;
    }
  });

  it("Enforces sequential video lock (403 VIDEO_LOCKED), deduplicates heartbeats, blocks same-segment cheat, flushes via worker, and unlocks rewatch + next video", async () => {
    // Create course, attach video 1 & video 2, publish v1, license to orgId, enroll employee
    const cRes = await app.inject({
      method: "POST",
      url: "/api/v1/courses",
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: {
        title: `Sequential Course ${runId}`,
        description: "Course verifying sequential playlist locking and Lua write-behind progress.",
      },
    });
    expect(cRes.statusCode).toBe(201);
    courseId = cRes.json().id;
    versionId = cRes.json().versions[0].id;

    for (const [idx, vid] of [video1Id, video2Id].entries()) {
      const linkRes = await app.inject({
        method: "POST",
        url: `/api/v1/courses/${courseId}/versions/${versionId}/videos`,
        headers: { authorization: `Bearer ${superAdminToken}` },
        payload: { videoId: vid, orderIndex: idx + 1, isRequired: true },
      });
      expect(linkRes.statusCode).toBe(201);
    }

    const pubRes = await app.inject({
      method: "POST",
      url: `/api/v1/courses/${courseId}/versions/${versionId}/publish`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(pubRes.statusCode).toBe(200);

    await app.inject({
      method: "POST",
      url: `/api/v1/courses/${courseId}/access`,
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { organizationId: orgId },
    });

    const enrollRes = await app.inject({
      method: "POST",
      url: "/api/v1/enrollments",
      headers: { authorization: `Bearer ${superAdminToken}` },
      payload: { userId: employeeId, courseId, organizationId: orgId },
    });
    expect(enrollRes.statusCode).toBe(201);

    // Video 2 must be locked (403 VIDEO_LOCKED) before Video 1 reaches 90%
    const lockedRes = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/videos/${video2Id}/playback-sessions`,
      headers: { authorization: `Bearer ${employeeToken}` },
    });
    expect(lockedRes.statusCode).toBe(403);
    expect(lockedRes.json().error.code).toBe("VIDEO_LOCKED");

    // Start Video 1 session
    const sess1Res = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/videos/${video1Id}/playback-sessions`,
      headers: { authorization: `Bearer ${employeeToken}` },
    });
    expect(sess1Res.statusCode).toBe(201);
    const playbackSessionId = sess1Res.json().playbackSessionId;

    // Heartbeat seq 1: [0, 30] -> 30s unique
    const hb1 = await app.inject({
      method: "POST",
      url: "/api/v1/learn/progress/heartbeat",
      headers: { authorization: `Bearer ${employeeToken}` },
      payload: {
        playbackSessionId,
        seq: 1,
        intervalStart: 0,
        intervalEnd: 30,
        positionSecs: 30,
      },
    });
    expect(hb1.statusCode).toBe(200);
    expect(hb1.json().uniqueWatchedSecs).toBe(30);
    expect(hb1.json().mode).toBe("redis");

    // Duplicate seq 1 must not double-count
    const hbDup = await app.inject({
      method: "POST",
      url: "/api/v1/learn/progress/heartbeat",
      headers: { authorization: `Bearer ${employeeToken}` },
      payload: {
        playbackSessionId,
        seq: 1,
        intervalStart: 0,
        intervalEnd: 30,
        positionSecs: 30,
      },
    });
    expect(hbDup.json().duplicate).toBe(true);
    expect(hbDup.json().uniqueWatchedSecs).toBe(30);

    // Rewatching same [0, 30] segment with seq 2 must NOT inflate uniqueWatchedSecs
    const hbCheat = await app.inject({
      method: "POST",
      url: "/api/v1/learn/progress/heartbeat",
      headers: { authorization: `Bearer ${employeeToken}` },
      payload: {
        playbackSessionId,
        seq: 2,
        intervalStart: 0,
        intervalEnd: 30,
        positionSecs: 30,
      },
    });
    expect(hbCheat.json().uniqueWatchedSecs).toBe(30);
    expect(hbCheat.json().isCompleted).toBe(false);

    // Background worker flushes dirty Redis progress to PostgreSQL
    const flushRes = await flushDirtyProgressBatch(getPrisma(), 50);
    expect(flushRes.flushed).toBeGreaterThanOrEqual(1);

    // Watch [30, 65] and [65, 90] -> reaches 90s / 100s (90%) -> synchronous PostgreSQL completion
    await app.inject({
      method: "POST",
      url: "/api/v1/learn/progress/heartbeat",
      headers: { authorization: `Bearer ${employeeToken}` },
      payload: {
        playbackSessionId,
        seq: 3,
        intervalStart: 30,
        intervalEnd: 65,
        positionSecs: 65,
      },
    });

    const hbComplete = await app.inject({
      method: "POST",
      url: "/api/v1/learn/progress/heartbeat",
      headers: { authorization: `Bearer ${employeeToken}` },
      payload: {
        playbackSessionId,
        seq: 4,
        intervalStart: 65,
        intervalEnd: 90,
        positionSecs: 90,
      },
    });
    expect(hbComplete.statusCode).toBe(200);
    expect(hbComplete.json().uniqueWatchedSecs).toBe(90);
    expect(hbComplete.json().isCompleted).toBe(true);

    // Video 2 is now unlocked!
    const sess2Res = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/videos/${video2Id}/playback-sessions`,
      headers: { authorization: `Bearer ${employeeToken}` },
    });
    expect(sess2Res.statusCode).toBe(201);

    // Rewatching Video 1 is still allowed
    const rewatchRes = await app.inject({
      method: "POST",
      url: `/api/v1/learn/courses/${courseId}/videos/${video1Id}/playback-sessions`,
      headers: { authorization: `Bearer ${employeeToken}` },
    });
    expect(rewatchRes.statusCode).toBe(201);
    expect(rewatchRes.json().isCompleted).toBe(true);

    // Redis-outage fallback on Video 2 persists directly to PostgreSQL
    const sess2Id = sess2Res.json().playbackSessionId;
    const fallbackRes = await recordHeartbeat(
      { userId: employeeId, organizationId: orgId, role: "EMPLOYEE" },
      {
        playbackSessionId: sess2Id,
        seq: 1,
        intervalStart: 0,
        intervalEnd: 25,
        positionSecs: 25,
      },
      { forceRedisUnavailable: true },
    );
    expect(fallbackRes.mode).toBe("postgres_fallback");
    expect(fallbackRes.uniqueWatchedSecs).toBe(25);
  });
});
