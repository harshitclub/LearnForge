import { shutdown } from "./lifecycle.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import {
  vi,
  afterEach,
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, signAccessJwt } from "../src/infra/crypto.js";
import { getPrisma, withSuperAdminBypassTx } from "../src/infra/prisma.js";
import { getRedisCache } from "../src/infra/redisCache.js";
import { headStorageObject, putStorageObject } from "../src/infra/storage.js";
import {
  ACK_LUA,
  buildProgressHashKey,
  DIRTY_PROGRESS_ZSET_KEY,
} from "../src/modules/progress/luaScripts.js";
import { processAssignments } from "../src/workers/assignment.worker.js";
import { recordHeartbeat } from "../src/modules/progress/progress.service.js";
import { flushDirtyProgressBatch } from "../src/workers/progressFlush.worker.js";

describe("Video Uploads, Enrollments, Sequential Playback & Redis Write-Behind Progress", () => {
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

  afterEach(() => {
    vi.restoreAllMocks();
  });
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
    await shutdown(app);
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
    await expect(
      headStorageObject(badData.stagingObjectKey),
    ).rejects.toBeTruthy();

    // 2. Valid MP4 files (ftyp box at bytes 4..7)
    const movie = Buffer.alloc(36);
    movie.writeUInt32BE(36);
    movie.write("moov", 4);
    movie.writeUInt32BE(28, 8);
    movie.write("mvhd", 12);
    movie.writeUInt32BE(1000, 28);
    movie.writeUInt32BE(100000, 32);
    const validMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
      Buffer.from("mp42\x00\x00\x00\x00mp42isom"),
      movie,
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
        payload: { durationSeconds: 7 },
      });
      expect(confirmRes.statusCode).toBe(200);
      expect(confirmRes.json().durationSeconds).toBe(100);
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
        description:
          "Course verifying sequential playlist locking and Lua write-behind progress.",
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

    const authoringUrl = `/api/v1/courses/${courseId}/versions/${versionId}`;
    const draft = await app.inject({
      method: "GET",
      url: authoringUrl,
      headers: { authorization: "Bearer " + superAdminToken },
    });
    expect(draft.statusCode).toBe(200);
    expect(
      draft.json().videos.map((row: { video: { id: string } }) => row.video.id),
    ).toEqual([video1Id, video2Id]);
    expect(draft.body).not.toContain("ObjectKey");
    const denied = await app.inject({
      method: "GET",
      url: authoringUrl,
      headers: { authorization: "Bearer " + employeeToken },
    });
    expect(denied.statusCode).toBe(403);

    const auth = { authorization: "Bearer " + superAdminToken };
    const original = [video1Id, video2Id].map((videoId) => ({
      videoId,
      moduleName: "Lessons",
      isRequired: true,
    }));
    const edit = (before: typeof original, videos: typeof original) =>
      app.inject({
        method: "PATCH",
        url: authoringUrl + "/playlist",
        headers: auth,
        payload: { original: before, videos },
      });
    const reversed = [...original].reverse();
    expect((await edit(original, reversed)).statusCode).toBe(200);
    expect((await edit(original, [])).statusCode).toBe(409);
    expect((await edit(reversed, original)).statusCode).toBe(200);
    const material = (data: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: authoringUrl + "/resources",
        headers: auth,
        payload: { title: "Module notes", moduleName: "Intro", ...data },
      });
    const pdf = await material({
      kind: "PDF",
      file: Buffer.from("%PDF-1.4 test %%EOF").toString("base64"),
    });
    expect(pdf.statusCode, pdf.body).toBe(200);
    const quiz = await material({
      kind: "PRACTICE",
      quiz: [
        {
          prompt: "Choose A",
          explanation: "Explanation",
          points: 3,
          options: [
            { label: "A", isCorrect: true },
            { label: "B", isCorrect: false },
          ],
        },
      ],
    });
    expect(quiz.statusCode, quiz.body).toBe(200);
    const learn = "/api/v1/learn/courses/" + courseId + "/resources/";
    const learnerHeaders = { authorization: "Bearer " + employeeToken };
    const file = () =>
      app.inject({ url: learn + pdf.json().id, headers: learnerHeaders });
    expect((await file()).statusCode).toBe(403);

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
    expect((await edit(original, [])).statusCode).toBe(409);
    expect((await file()).json().file).toBeTruthy();
    const practice = learn + quiz.json().id;
    const shown = await app.inject({ url: practice, headers: learnerHeaders });
    expect(shown.body).not.toContain("isCorrect");
    expect(shown.body).not.toContain("Explanation");
    const answered = await app.inject({
      method: "POST",
      url: practice + "/complete",
      headers: learnerHeaders,
      payload: { answers: [0] },
    });
    expect(answered.json()).toMatchObject({
      score: 100,
      feedback: [{ correct: true, explanation: "Explanation" }],
    });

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
    let playbackSessionId = sess1Res.json().playbackSessionId;

    // Heartbeat seq 1: [0, 30] -> 30s unique
    const early = await recordHeartbeat(
      { userId: employeeId, organizationId: orgId, role: "EMPLOYEE" },
      {
        playbackSessionId,
        seq: 1,
        intervalStart: 0,
        intervalEnd: 30,
        positionSecs: 30,
      },
    ).catch((e) => e.code);
    expect(early).toBe("WATCH_TIME_EXCEEDED");
    let clock = Date.now() + 31000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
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
    const redis = getRedisCache();
    const key = buildProgressHashKey({
      organizationId: orgId,
      userId: employeeId,
      courseVersionId: versionId,
      videoId: video1Id,
    });
    const scheduled = await redis.zscore(DIRTY_PROGRESS_ZSET_KEY, key);
    expect(scheduled).not.toBeNull();
    const old = await redis.hgetall(key);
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
    clock += 31000;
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

    expect(await redis.zscore(DIRTY_PROGRESS_ZSET_KEY, key)).toBe(scheduled);
    expect(
      await redis.eval(
        ACK_LUA,
        2,
        key,
        DIRTY_PROGRESS_ZSET_KEY,
        old.revision!,
        old.sessionGeneration!,
      ),
    ).toBe(0);
    const reopened = await app.inject({
      method: "POST",
      url:
        "/api/v1/learn/courses/" +
        courseId +
        "/videos/" +
        video1Id +
        "/playback-sessions",
      headers: { authorization: "Bearer " + employeeToken },
    });
    expect(reopened.json().uniqueWatchedSecs).toBe(30);
    playbackSessionId = reopened.json().playbackSessionId;
    clock += 36000;
    // Background worker flushes dirty Redis progress to PostgreSQL
    const flushes = await Promise.all([
      flushDirtyProgressBatch(getPrisma(), 50),
      flushDirtyProgressBatch(getPrisma(), 50),
    ]);
    expect(flushes.some((r) => r.flushed > 0)).toBe(true);
    expect(await redis.zscore(DIRTY_PROGRESS_ZSET_KEY, key)).toBeNull();
    const saved = await withSuperAdminBypassTx((tx) =>
      tx.videoProgress.findFirstOrThrow({
        where: { userId: employeeId, videoId: video1Id },
      }),
    );
    expect(saved.uniqueWatchedSecs).toBe(30);
    expect(saved.sessionGeneration).toBe(reopened.json().sessionGeneration);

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

    clock += 26000;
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
    clock += 26000;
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
    clock += 26000;
    const recovered = await recordHeartbeat(
      { userId: employeeId, organizationId: orgId, role: "EMPLOYEE" },
      {
        playbackSessionId: sess2Id,
        seq: 2,
        intervalStart: 25,
        intervalEnd: 50,
        positionSecs: 50,
      },
    );
    expect(recovered.uniqueWatchedSecs).toBe(50);
    for (const [seq, start] of [
      [3, 50],
      [4, 70],
    ] as const) {
      clock += 21000;
      await recordHeartbeat(
        { userId: employeeId, organizationId: orgId, role: "EMPLOYEE" },
        {
          playbackSessionId: sess2Id,
          seq,
          intervalStart: start,
          intervalEnd: start + 20,
          positionSecs: start + 20,
        },
      );
    }
    const certs = await app.inject({
      url: "/api/v1/learn/certificates",
      headers: { authorization: "Bearer " + employeeToken },
    });
    expect(certs.json()).toMatchObject([{ scorePercent: null }]);
    now.mockRestore();
    const renew = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/learn/playback-sessions/" + sess2Id + "/renew",
        headers: { authorization: "Bearer " + employeeToken },
      });
    expect((await renew()).statusCode).toBe(200);
    const adminHeaders = { authorization: "Bearer " + superAdminToken };
    for (const [kind, id] of [
      ["employee", employeeId],
      ["course", courseId],
    ]) {
      const options = await app.inject({
        method: "GET",
        headers: adminHeaders,
        url:
          "/api/v1/enrollments/options?organizationId=" +
          orgId +
          "&kind=" +
          kind +
          "&id=" +
          id,
      });
      expect(options.json().items).toMatchObject([{ id }]);
    }
    const revoke = await app.inject({
      method: "PATCH",
      headers: adminHeaders,
      url: "/api/v1/enrollments/" + enrollRes.json().id + "/revoke",
      payload: { organizationId: orgId },
    });
    expect(revoke.json().status).toBe("REVOKED");
    expect((await file()).statusCode).toBe(404);
    expect((await renew()).statusCode).toBe(403);
    const assign = (reactivate: boolean) =>
      app.inject({
        method: "POST",
        headers: adminHeaders,
        url: "/api/v1/enrollments",
        payload: {
          organizationId: orgId,
          userId: employeeId,
          courseId,
          reactivate,
        },
      });
    expect((await assign(false)).statusCode).toBe(409);
    expect((await assign(true)).json()).toMatchObject({
      id: enrollRes.json().id,
      courseVersionId: versionId,
      status: "COMPLETED",
    });
    expect((await renew()).statusCode).toBe(200);
    await withSuperAdminBypassTx((tx) =>
      tx.organizationCourseAccess.deleteMany({
        where: { organizationId: orgId, courseId },
      }),
    );
    expect((await renew()).statusCode).toBe(403);
  });
  it("deduplicates a team, department and direct users, retries safely and preserves completion", async () => {
    const departmentId = randomUUID(),
      teamId = randomUUID(),
      newId = randomUUID(),
      disabledId = randomUUID();
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organizationCourseAccess.create({
        data: { organizationId: orgId, courseId },
      });
      await tx.department.create({
        data: { organizationId: orgId, id: departmentId, name: "IT" },
      });
      await tx.team.create({
        data: { id: teamId, departmentId, organizationId: orgId, name: "App" },
      });
      for (const id of [newId, disabledId]) {
        await tx.user.create({
          data: {
            id,
            departmentId,
            organizationId: orgId,
            email: id + "@local.test",
            passwordHash: "unused",
            status: "ACTIVE",
            fullName: "Test Member",
          },
        });
        await tx.teamMembership.create({
          data: { teamId, departmentId, organizationId: orgId, userId: id },
        });
      }
    });
    const url = "/api/v1/enrollments/batches";
    const headers = {
      authorization: "Bearer " + superAdminToken,
      "idempotency-key": randomUUID(),
    };
    const dueAt = "2099-01-01T00:15:00+05:30";
    const payload = {
      organizationId: orgId,
      courseId,
      departmentIds: [departmentId],
      teamIds: [teamId],
      userIds: [employeeId, newId],
      mandatory: true,
      dueAt,
    };
    const post = () => app.inject({ method: "POST", url, headers, payload });
    const res = await post();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().total).toBe(3);
    expect((await post()).json()).toEqual(res.json());
    await withSuperAdminBypassTx((tx) =>
      tx.user.update({
        where: { id: disabledId },
        data: { status: "DISABLED" },
      }),
    );
    await processAssignments(getPrisma());
    await processAssignments(getPrisma());
    const result = await app.inject({
      url: url + "/" + res.json().id + "?organizationId=" + orgId,
      headers,
    });
    expect(result.json().counts).toEqual({
      INACTIVE: 1,
      ASSIGNED: 1,
      COMPLETED: 1,
    });
    const enrollment = await withSuperAdminBypassTx((tx) =>
      tx.courseEnrollment.findFirstOrThrow({ where: { userId: newId } }),
    );
    expect(enrollment.dueAt?.toISOString()).toBe("2098-12-31T18:45:00.000Z");
    expect(enrollment.mandatory).toBe(true);
    await withSuperAdminBypassTx((tx) =>
      tx.courseEnrollment.update({
        where: { id: enrollment.id },
        data: { dueAt: new Date(0) },
      }),
    );
    const overdue = await app.inject({
      url: "/api/v1/enrollments?overdue=true&organizationId=" + orgId,
      headers,
    });
    expect(overdue.json().items).toMatchObject([{ userId: newId }]);
    const update = await app.inject({
      method: "PATCH",
      url: "/api/v1/enrollments/" + enrollment.id + "/policy",
      headers,
      payload: { organizationId: orgId, mandatory: false, dueAt: null },
    });
    expect(update.statusCode).toBe(200);
    headers["idempotency-key"] = randomUUID();
    const invalid = await app.inject({
      method: "POST",
      url,
      headers,
      payload: { ...payload, userIds: [superAdminId] },
    });
    expect(invalid.statusCode).toBe(400);
    const retry = await post();
    await withSuperAdminBypassTx((tx) =>
      tx.organizationCourseAccess.deleteMany({
        where: { organizationId: orgId, courseId },
      }),
    );
    await processAssignments(getPrisma());
    expect(
      (
        await app.inject({
          url: url + "/" + retry.json().id + "?organizationId=" + orgId,
          headers,
        })
      ).json().counts,
    ).toEqual({ UNAVAILABLE: 3 });
  });

  it("resumes a large department snapshot across worker transactions", async () => {
    const departmentId = randomUUID();
    await withSuperAdminBypassTx(async (tx) => {
      await tx.organization.update({
        where: { id: orgId },
        data: { maxEmployees: 200 },
      });
      await tx.organizationCourseAccess.create({
        data: { organizationId: orgId, courseId },
      });
      await tx.department.create({
        data: { organizationId: orgId, id: departmentId, name: "Operations" },
      });
      await tx.user.createMany({
        data: Array.from({ length: 101 }, () => ({
          departmentId,
          organizationId: orgId,
          email: randomUUID() + "@local.test",
          passwordHash: "unused",
          status: "ACTIVE" as const,
          fullName: "Operator",
        })),
      });
    });
    const headers = {
      authorization: "Bearer " + superAdminToken,
      "idempotency-key": randomUUID(),
    };
    const url = "/api/v1/enrollments/batches";
    const result = await app.inject({
      method: "POST",
      url,
      headers,
      payload: {
        organizationId: orgId,
        courseId,
        departmentIds: [departmentId],
        mandatory: false,
        dueAt: null,
      },
    });
    expect(result.statusCode, result.body).toBe(202);
    const get = () =>
      app.inject({
        url:
          url +
          "/" +
          result.json().id +
          "?organizationId=" +
          orgId +
          "&limit=8",
        headers,
      });
    await processAssignments(getPrisma());
    expect((await get()).json()).toMatchObject({
      finishedAt: null,
      counts: { PENDING: 1, ASSIGNED: 100 },
    });
    await processAssignments(getPrisma());
    const final = (await get()).json();
    expect(final.counts).toEqual({ ASSIGNED: 101 });
    expect(final.items).toHaveLength(8);
    expect(final.nextCursor).toBeTruthy();
    expect(final.finishedAt).toBeTruthy();
  });
  it("serializes publishing against edits, keeps bank revisions and blocks archived authoring", async () => {
    const headers = { authorization: "Bearer " + superAdminToken };
    const url = "/api/v1/courses/" + courseId;
    const patch = await app.inject({
      method: "PATCH",
      url,
      headers,
      payload: { title: "Updated course" },
    });
    expect(patch.statusCode).toBe(200);
    const draft = await app.inject({
      method: "POST",
      url: url + "/versions",
      headers,
    });
    const version = url + "/versions/" + draft.json().id;
    const link = await app.inject({
      method: "POST",
      url: version + "/videos",
      headers,
      payload: { videoId: video1Id, orderIndex: 1, isRequired: true },
    });
    expect(link.statusCode).toBe(201);
    const [publish, edit] = await Promise.all([
      app.inject({ method: "POST", url: version + "/publish", headers }),
      app.inject({
        method: "PATCH",
        url: version + "/playlist",
        headers,
        payload: {
          original: [
            { videoId: video1Id, moduleName: "Lessons", isRequired: true },
          ],
          videos: [],
        },
      }),
    ]);
    expect([publish.statusCode, edit.statusCode]).toSatisfy(
      ([p, e]: number[]) =>
        (p === 200 && e === 409) || (p === 400 && e === 200),
    );
    const bank = (previousId?: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/question-bank",
        headers,
        payload: {
          previousId,
          question: {
            prompt: "Which option?",
            points: 3,
            explanation: "Test",
            options: [
              { label: "A", isCorrect: true },
              { label: "B", isCorrect: false },
            ],
          },
        },
      });
    const first = await bank();
    expect(first.json().revision).toBe(1);
    expect((await bank(first.json().id)).json().revision).toBe(2);
    expect((await bank(first.json().id)).statusCode).toBe(409);
    expect(
      (await app.inject({ method: "POST", url: url + "/archive", headers }))
        .statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "POST", url: url + "/versions", headers }))
        .statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          url: "/api/v1/learn/courses/" + courseId,
          headers: { authorization: "Bearer " + employeeToken },
        })
      ).statusCode,
    ).toBe(200);
  });
});
