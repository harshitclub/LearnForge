import { withTenantTx, type TxClient } from "../../infra/prisma.js";
import { getRedisCache } from "../../infra/redisCache.js";
import { createPresignedGetUrl } from "../../infra/storage.js";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";
import { mergeWatchedIntervals, type WatchedInterval } from "./intervals.js";
import {
  buildProgressHashKey,
  DIRTY_PROGRESS_ZSET_KEY,
  HEARTBEAT_LUA,
} from "./luaScripts.js";

import { requireLicense } from "../enrollments/enrollments.service.js";
import { completePlaylist } from "../certificates/issue.js";
import { flushProgress, lockProgress } from "./persist.js";
const PLAYBACK_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_HEARTBEAT_SPAN_SECS = 45;
function licenseTtl(end:Date|null) {
 const seconds=end?Math.floor((end.getTime()-Date.now())/1000):900;
 if(seconds<1)throw new ForbiddenError("COURSE_NOT_LICENSED","Course license expired.");
 return Math.min(900,seconds)
}

export async function createPlaybackSession(
  actor: AuthenticatedActor,
  courseId: string,
  videoId: string,
) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PLAYBACK_SESSION_TTL_MS);

  const sessionInfo = await withTenantTx(actor.organizationId, async (tx) => {
    const licenseEnd=await requireLicense(tx, actor.organizationId, courseId);
    const enrollment = await tx.courseEnrollment.findFirst({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        courseId,
        status: { in: ["ACTIVE", "COMPLETED"] },
      },
      include: {
        courseVersion: {
          include: {
            videos: {
              orderBy: { orderIndex: "asc" },
              include: {
                video: {
                  select: {
                    id: true,
                    durationSeconds: true,
                    finalObjectKey: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!enrollment) {
      throw new ForbiddenError(
        "ENROLLMENT_NOT_ACTIVE",
        "Active course enrollment not found",
      );
    }

    const targetLink = enrollment.courseVersion.videos.find(
      (v) => v.videoId === videoId,
    );
    if (
      !targetLink ||
      targetLink.video.status !== "READY" ||
      !targetLink.video.finalObjectKey
    ) {
      throw new NotFoundError(
        "VIDEO_NOT_IN_COURSE",
        "Video not available in enrolled course",
      );
    }

    // Sequential playlist lock check using durable PostgreSQL VideoProgress
    const priorRequiredVideoIds = enrollment.courseVersion.videos
      .filter((v) => v.isRequired && v.orderIndex < targetLink.orderIndex)
      .map((v) => v.videoId);

    if (priorRequiredVideoIds.length > 0) {
      const completedPrior = await tx.videoProgress.count({
        where: {
          organizationId: actor.organizationId,
          userId: actor.userId,
          courseVersionId: enrollment.courseVersionId,
          videoId: { in: priorRequiredVideoIds },
          isCompleted: true,
        },
      });
      if (completedPrior < priorRequiredVideoIds.length) {
        throw new ForbiddenError(
          "VIDEO_LOCKED",
          "Previous required videos must reach 90% completion before unlocking this video",
        );
      }
    }

    // Increment sessionGeneration on VideoProgress to fence older sessions
    const progress = await tx.videoProgress.upsert({
      where: {
        userId_courseVersionId_videoId: {
          userId: actor.userId,
          courseVersionId: enrollment.courseVersionId,
          videoId,
        },
      },
      create: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        courseVersionId: enrollment.courseVersionId,
        videoId,
        sessionGeneration: 1,
      },
      update: {
        sessionGeneration: { increment: 1 },
      },
    });

    if (progress.isCompleted) await completePlaylist(tx, progress);
    const playbackSession = await tx.playbackSession.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        courseVersionId: enrollment.courseVersionId,
        videoId,
        sessionGeneration: progress.sessionGeneration,
        expiresAt,
      },
    });

    return {
      playbackSessionId: playbackSession.id,
      lastMs: playbackSession.lastHeartbeatAt.getTime(),
      sessionGeneration: progress.sessionGeneration,
      courseVersionId: enrollment.courseVersionId,
      licenseEnd,
      finalObjectKey: targetLink.video.finalObjectKey,
      durationSeconds: targetLink.video.durationSeconds,
      lastPositionSecs: progress.lastPositionSecs,
      uniqueWatchedSecs: progress.uniqueWatchedSecs,
      isCompleted: progress.isCompleted,
      intervals: (Array.isArray(progress.watchedIntervals)
        ? progress.watchedIntervals
        : []) as WatchedInterval[],
      revision: progress.revision,
    };
  });

  // Seed Redis write-behind hash with current durable state + new sessionGeneration
  try {
    const redis = getRedisCache();
    const hashKey = buildProgressHashKey({
      organizationId: actor.organizationId,
      userId: actor.userId,
      courseVersionId: sessionInfo.courseVersionId,
      videoId,
    });
    const [status, unique, complete, , position] = (await redis.eval(
      HEARTBEAT_LUA,
      2,
      hashKey,
      DIRTY_PROGRESS_ZSET_KEY,
      sessionInfo.sessionGeneration,
      0,
      0,
      0,
      0,
      Date.now(),
      sessionInfo.durationSeconds,
      actor.organizationId,
      actor.userId,
      sessionInfo.courseVersionId,
      videoId,
      "seed",
      JSON.stringify({
        intervals: sessionInfo.intervals,
        completed: Number(sessionInfo.isCompleted),
        unique: sessionInfo.uniqueWatchedSecs,
        position: sessionInfo.lastPositionSecs,
        revision: sessionInfo.revision,
        seq: 0,
        lastMs: sessionInfo.lastMs,
      }),
      sessionInfo.playbackSessionId,
    )) as [number, number, number, number, number];
    if (status === -1)
      throw new ConflictError(
        "PLAYBACK_SESSION_STALE",
        "Newer session started",
      );
    sessionInfo.uniqueWatchedSecs = unique;
    sessionInfo.isCompleted = Boolean(complete);
    sessionInfo.lastPositionSecs = position;
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Non-fatal: heartbeat falls back to PostgreSQL if Redis is unavailable
  }

  const ttl=licenseTtl(sessionInfo.licenseEnd);
  const playbackUrl = await createPresignedGetUrl({
    key: sessionInfo.finalObjectKey,
    expiresInSeconds: ttl,
  });

  return {
    urlExpiresAt: new Date(Date.now() + ttl*1000).toISOString(),
    playbackSessionId: sessionInfo.playbackSessionId,
    sessionGeneration: sessionInfo.sessionGeneration,
    playbackUrl,
    expiresAt: expiresAt.toISOString(),
    durationSeconds: sessionInfo.durationSeconds,
    lastPositionSecs: sessionInfo.lastPositionSecs,
    uniqueWatchedSecs: sessionInfo.uniqueWatchedSecs,
    isCompleted: sessionInfo.isCompleted,
  };
}

export async function renewPlayback(actor: AuthenticatedActor, id: string) {
  const { key, ttl } = await withTenantTx(actor.organizationId, async (tx) => {
    const session = await tx.playbackSession.findFirst({
      where: { id, userId: actor.userId, expiresAt: { gt: new Date() } },
    });
    if (!session)
      throw new NotFoundError("PLAYBACK_SESSION_EXPIRED", "Session expired");
    const enrollment = await tx.courseEnrollment.findFirst({
      where: {
        userId: actor.userId,
        courseVersionId: session.courseVersionId,
        status: { in: ["ACTIVE", "COMPLETED"] },
      },
    });
    if (!enrollment)
      throw new ForbiddenError(
        "ENROLLMENT_NOT_ACTIVE",
        "Enrollment unavailable",
      );
    const licenseEnd=await requireLicense(tx, actor.organizationId, enrollment.courseId);
    const progress = await tx.videoProgress.findFirst({
      where: {
        userId: actor.userId,
        courseVersionId: session.courseVersionId,
        videoId: session.videoId,
        sessionGeneration: session.sessionGeneration,
      },
    });
    if (!progress)
      throw new ConflictError("PLAYBACK_SESSION_STALE", "Session superseded");
    const video = await tx.video.findUniqueOrThrow({
      where: { id: session.videoId },
    });
    if (!video.finalObjectKey || video.status !== "READY")
      throw new NotFoundError("VIDEO_NOT_READY", "Video unavailable");
    return {
      key: video.finalObjectKey,
      ttl: Math.max(
        1,
        Math.min(
          licenseTtl(licenseEnd),
          Math.floor((session.expiresAt.getTime() - Date.now()) / 1000),
        ),
      ),
    };
  });
  return {
    playbackUrl: await createPresignedGetUrl({ key, expiresInSeconds: ttl }),
    urlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
  };
}
async function persistProgressDirectTx(
  tx: TxClient,
  params: {
    organizationId: string;
    userId: string;
    courseVersionId: string;
    videoId: string;
    sessionGeneration: number;
    seq: number;
    playbackSessionId: string;
    intervalStart: number;
    intervalEnd: number;
    positionSecs: number;
    playbackRate: number;
    durationSeconds: number;
  },
) {
  const existing = await lockProgress(
    tx,
    params.userId,
    params.courseVersionId,
    params.videoId,
  );
  const session = await tx.playbackSession.findUnique({
    where: { id: params.playbackSessionId },
  });
  if (!session || session.userId !== params.userId) {
    throw new NotFoundError(
      "PLAYBACK_SESSION_NOT_FOUND",
      "Playback session not found",
    );
  }

  if (existing.sessionGeneration !== params.sessionGeneration) {
    throw new ConflictError(
      "PLAYBACK_SESSION_STALE",
      "Playback session superseded",
    );
  }

  if (params.seq <= session.lastSequenceNumber) {
    return {
      duplicate: true,
      uniqueWatchedSecs: existing?.uniqueWatchedSecs ?? 0,
      isCompleted: existing?.isCompleted ?? false,
      persistedToPostgres: true,
    };
  }

  if (
    (params.intervalEnd - params.intervalStart) * 1000 >
    (Date.now() - session.lastHeartbeatAt.getTime()) * params.playbackRate
  )
    throw new AppError(
      400,
      "WATCH_TIME_EXCEEDED",
      "Watch interval exceeds elapsed time",
    );
  await tx.playbackSession.update({
    where: { id: session.id },
    data: {
      lastSequenceNumber: params.seq,
      lastHeartbeatAt: new Date(),
    },
  });

  const existingIntervals = (
    Array.isArray(existing?.watchedIntervals) ? existing.watchedIntervals : []
  ) as WatchedInterval[];

  const { merged, uniqueSeconds } = mergeWatchedIntervals(existingIntervals, [
    params.intervalStart,
    params.intervalEnd,
  ]);
  const threshold = Math.ceil(params.durationSeconds * 0.9);
  const completedNow =
    Boolean(existing?.isCompleted) ||
    (params.durationSeconds > 0 && uniqueSeconds >= threshold);

  await tx.videoProgress.update({
    where: { id: existing.id },
    data: {
      watchedIntervals: merged,
      uniqueWatchedSecs: uniqueSeconds,
      lastPositionSecs: params.positionSecs,
      isCompleted: completedNow,
      completedAt: existing?.completedAt ?? (completedNow ? new Date() : null),
      revision: { increment: 1 },
      sessionGeneration: params.sessionGeneration,
    },
  });

  if (completedNow && !existing.isCompleted) await completePlaylist(tx, params);
  return {
    duplicate: false,
    uniqueWatchedSecs: uniqueSeconds,
    isCompleted: completedNow,
    persistedToPostgres: true,
  };
}

export async function recordHeartbeat(
  actor: AuthenticatedActor,
  input: {
    playbackSessionId: string;
    seq: number;
    playbackRate?: number;
    intervalStart: number;
    intervalEnd: number;
    positionSecs: number;
  },
  options?: { forceRedisUnavailable?: boolean },
) {
  if (input.intervalEnd < input.intervalStart) {
    throw new AppError(
      400,
      "INVALID_INTERVAL",
      "intervalEnd must be >= intervalStart",
    );
  }
  if (input.intervalEnd - input.intervalStart > MAX_HEARTBEAT_SPAN_SECS) {
    throw new AppError(
      400,
      "HEARTBEAT_SPAN_TOO_LARGE",
      `Single heartbeat interval cannot exceed ${MAX_HEARTBEAT_SPAN_SECS} seconds`,
    );
  }

  const sessionContext = await withTenantTx(
    actor.organizationId,
    async (tx) => {
      const session = await tx.playbackSession.findFirst({
        where: {
          id: input.playbackSessionId,
          organizationId: actor.organizationId,
          userId: actor.userId,
        },
      });
      if (!session || session.expiresAt <= new Date()) {
        throw new NotFoundError(
          "PLAYBACK_SESSION_EXPIRED",
          "Playback session not found or expired",
        );
      }

      const [enrollment, video, progress] = await Promise.all([
        tx.courseEnrollment.findFirst({
          where: {
            organizationId: actor.organizationId,
            userId: actor.userId,
            courseVersionId: session.courseVersionId,
            status: { in: ["ACTIVE", "COMPLETED"] },
          },
          select: { id: true, courseId: true },
        }),
        tx.video.findUnique({
          where: { id: session.videoId },
          select: { durationSeconds: true },
        }),
        tx.videoProgress.findFirst({
          where: {
            userId: actor.userId,
            courseVersionId: session.courseVersionId,
            videoId: session.videoId,
          },
        }),
      ]);
      if (!progress || progress.sessionGeneration !== session.sessionGeneration)
        throw new ConflictError(
          "PLAYBACK_SESSION_STALE",
          "Playback session superseded",
        );
      if (!enrollment) {
        throw new ForbiddenError(
          "ENROLLMENT_NOT_ACTIVE",
          "Course enrollment is not active",
        );
      }

      await requireLicense(tx, actor.organizationId, enrollment.courseId);
      return {
        session,
        progress,
        durationSeconds: video?.durationSeconds ?? 0,
      };
    },
  );

  const { session, durationSeconds, progress } = sessionContext;
  const clampedStart = Math.min(input.intervalStart, durationSeconds);
  const clampedEnd = Math.min(input.intervalEnd, durationSeconds);
  const clampedPos = Math.min(input.positionSecs, durationSeconds);

  const hashKey = buildProgressHashKey({
    organizationId: actor.organizationId,
    userId: actor.userId,
    courseVersionId: session.courseVersionId,
    videoId: session.videoId,
  });

  if (!options?.forceRedisUnavailable) {
    try {
      const redis = getRedisCache();
      const rawRes = (await redis.eval(
        HEARTBEAT_LUA,
        2,
        hashKey,
        DIRTY_PROGRESS_ZSET_KEY,
        String(session.sessionGeneration),
        String(input.seq),
        String(clampedStart),
        String(clampedEnd),
        String(clampedPos),
        String(Date.now()),
        String(durationSeconds),
        actor.organizationId,
        actor.userId,
        session.courseVersionId,
        session.videoId,
        input.playbackRate ?? 1,
        JSON.stringify({
          intervals: progress.watchedIntervals,
          unique: progress.uniqueWatchedSecs,
          completed: Number(progress.isCompleted),
          position: progress.lastPositionSecs,
          revision: progress.revision,
          seq: session.lastSequenceNumber,
          lastMs: session.lastHeartbeatAt.getTime(),
        }),
        session.id,
      )) as [number, number, number, number];

      const [status, uniqueWatchedSecs, isCompletedInt] = rawRes;
      if (status === -2)
        throw new AppError(
          400,
          "WATCH_TIME_EXCEEDED",
          "Watch interval exceeds elapsed time",
        );
      if (status === -1) {
        throw new ConflictError(
          "PLAYBACK_SESSION_STALE",
          "Playback session superseded by a newer session",
        );
      }

      const isCompleted = isCompletedInt === 1;
      if (isCompleted && !progress.isCompleted) {
        try {
          if (!(await flushProgress(hashKey))) throw Error("Missing progress");
        } catch {
          throw new AppError(
            503,
            "COMPLETION_PENDING",
            "Retry to confirm completion",
          );
        }
      }
      return {
        duplicate: status === 0,
        uniqueWatchedSecs,
        isCompleted,
        mode: "redis" as const,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Controlled PostgreSQL fallback when Redis is unavailable
    }
  }

  const pgRes = await withTenantTx(actor.organizationId, (tx) =>
    persistProgressDirectTx(tx, {
      organizationId: actor.organizationId,
      userId: actor.userId,
      courseVersionId: session.courseVersionId,
      videoId: session.videoId,
      sessionGeneration: session.sessionGeneration,
      seq: input.seq,
      playbackRate: input.playbackRate ?? 1,
      playbackSessionId: session.id,
      intervalStart: clampedStart,
      intervalEnd: clampedEnd,
      positionSecs: clampedPos,
      durationSeconds,
    }),
  );

  return {
    duplicate: pgRes.duplicate,
    uniqueWatchedSecs: pgRes.uniqueWatchedSecs,
    isCompleted: pgRes.isCompleted,
    mode: "postgres_fallback" as const,
  };
}
