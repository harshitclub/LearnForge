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
  ACK_LUA,
  buildProgressHashKey,
  DIRTY_PROGRESS_ZSET_KEY,
  HEARTBEAT_LUA,
} from "./luaScripts.js";

const PLAYBACK_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_HEARTBEAT_SPAN_SECS = 45;

export async function createPlaybackSession(
  actor: AuthenticatedActor,
  courseId: string,
  videoId: string,
) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PLAYBACK_SESSION_TTL_MS);

  const sessionInfo = await withTenantTx(actor.organizationId, async (tx) => {
    const enrollment = await tx.courseEnrollment.findFirst({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        courseId,
        status: "ACTIVE",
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
    if (!targetLink || targetLink.video.status !== "READY" || !targetLink.video.finalObjectKey) {
      throw new NotFoundError("VIDEO_NOT_IN_COURSE", "Video not available in enrolled course");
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
      sessionGeneration: progress.sessionGeneration,
      courseVersionId: enrollment.courseVersionId,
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
    await redis.hset(hashKey, {
      organizationId: actor.organizationId,
      userId: actor.userId,
      courseVersionId: sessionInfo.courseVersionId,
      videoId,
      sessionGeneration: String(sessionInfo.sessionGeneration),
      lastSeq: "0",
      lastPositionSecs: String(sessionInfo.lastPositionSecs),
      intervals: JSON.stringify(sessionInfo.intervals),
      uniqueWatchedSecs: String(sessionInfo.uniqueWatchedSecs),
      isCompleted: sessionInfo.isCompleted ? "1" : "0",
      revision: String(sessionInfo.revision),
      dirty: "0",
    });
    await redis.expire(hashKey, 14_400);
  } catch {
    // Non-fatal: heartbeat falls back to PostgreSQL if Redis is unavailable
  }

  const playbackUrl = await createPresignedGetUrl({
    key: sessionInfo.finalObjectKey,
    expiresInSeconds: 3600,
  });

  return {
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
    durationSeconds: number;
  },
) {
  const session = await tx.playbackSession.findUnique({
    where: { id: params.playbackSessionId },
  });
  if (!session || session.userId !== params.userId) {
    throw new NotFoundError("PLAYBACK_SESSION_NOT_FOUND", "Playback session not found");
  }
  if (session.sessionGeneration < params.sessionGeneration) {
    throw new ConflictError("PLAYBACK_SESSION_STALE", "Playback session superseded");
  }

  const existing = await tx.videoProgress.findUnique({
    where: {
      userId_courseVersionId_videoId: {
        userId: params.userId,
        courseVersionId: params.courseVersionId,
        videoId: params.videoId,
      },
    },
  });

  if (existing && existing.sessionGeneration > params.sessionGeneration) {
    throw new ConflictError("PLAYBACK_SESSION_STALE", "Playback session superseded");
  }

  if (params.seq <= session.lastSequenceNumber) {
    return {
      duplicate: true,
      uniqueWatchedSecs: existing?.uniqueWatchedSecs ?? 0,
      isCompleted: existing?.isCompleted ?? false,
      persistedToPostgres: true,
    };
  }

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
  const threshold = Math.floor(params.durationSeconds * 0.9);
  const completedNow =
    Boolean(existing?.isCompleted) ||
    (params.durationSeconds > 0 && uniqueSeconds >= threshold);

  await tx.videoProgress.upsert({
    where: {
      userId_courseVersionId_videoId: {
        userId: params.userId,
        courseVersionId: params.courseVersionId,
        videoId: params.videoId,
      },
    },
    create: {
      organizationId: params.organizationId,
      userId: params.userId,
      courseVersionId: params.courseVersionId,
      videoId: params.videoId,
      watchedIntervals: merged,
      uniqueWatchedSecs: uniqueSeconds,
      lastPositionSecs: params.positionSecs,
      isCompleted: completedNow,
      completedAt: completedNow ? new Date() : null,
      revision: 1,
      sessionGeneration: params.sessionGeneration,
    },
    update: {
      watchedIntervals: merged,
      uniqueWatchedSecs: uniqueSeconds,
      lastPositionSecs: params.positionSecs,
      isCompleted: completedNow,
      completedAt: existing?.completedAt ?? (completedNow ? new Date() : null),
      revision: { increment: 1 },
      sessionGeneration: params.sessionGeneration,
    },
  });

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
    intervalStart: number;
    intervalEnd: number;
    positionSecs: number;
  },
  options?: { forceRedisUnavailable?: boolean },
) {
  if (input.intervalEnd < input.intervalStart) {
    throw new AppError(400, "INVALID_INTERVAL", "intervalEnd must be >= intervalStart");
  }
  if (input.intervalEnd - input.intervalStart > MAX_HEARTBEAT_SPAN_SECS) {
    throw new AppError(
      400,
      "HEARTBEAT_SPAN_TOO_LARGE",
      `Single heartbeat interval cannot exceed ${MAX_HEARTBEAT_SPAN_SECS} seconds`,
    );
  }

  const sessionContext = await withTenantTx(actor.organizationId, async (tx) => {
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

    const [enrollment, video] = await Promise.all([
      tx.courseEnrollment.findFirst({
        where: {
          organizationId: actor.organizationId,
          userId: actor.userId,
          courseVersionId: session.courseVersionId,
          status: "ACTIVE",
        },
        select: { id: true },
      }),
      tx.video.findUnique({
        where: { id: session.videoId },
        select: { durationSeconds: true },
      }),
    ]);

    if (!enrollment) {
      throw new ForbiddenError("ENROLLMENT_NOT_ACTIVE", "Course enrollment is not active");
    }

    return {
      session,
      durationSeconds: video?.durationSeconds ?? 0,
    };
  });

  const { session, durationSeconds } = sessionContext;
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
      )) as [number, number, number, number];

      const [status, uniqueWatchedSecs, isCompletedInt, revision] = rawRes;
      if (status === -1) {
        throw new ConflictError(
          "PLAYBACK_SESSION_STALE",
          "Playback session superseded by a newer session",
        );
      }

      const isCompleted = isCompletedInt === 1;
      if (status === 0) {
        return {
          duplicate: true,
          uniqueWatchedSecs,
          isCompleted,
          mode: "redis" as const,
        };
      }

      // Synchronous PostgreSQL persistence as soon as video reaches 90% completion
      if (isCompleted) {
        const intervalsRaw = await redis.hget(hashKey, "intervals");
        const parsedIntervals = intervalsRaw
          ? (JSON.parse(intervalsRaw) as WatchedInterval[])
          : [];

        await withTenantTx(actor.organizationId, async (tx) => {
          await tx.videoProgress.upsert({
            where: {
              userId_courseVersionId_videoId: {
                userId: actor.userId,
                courseVersionId: session.courseVersionId,
                videoId: session.videoId,
              },
            },
            create: {
              organizationId: actor.organizationId,
              userId: actor.userId,
              courseVersionId: session.courseVersionId,
              videoId: session.videoId,
              watchedIntervals: parsedIntervals,
              uniqueWatchedSecs,
              lastPositionSecs: clampedPos,
              isCompleted: true,
              completedAt: new Date(),
              revision,
              sessionGeneration: session.sessionGeneration,
            },
            update: {
              watchedIntervals: parsedIntervals,
              uniqueWatchedSecs,
              lastPositionSecs: clampedPos,
              isCompleted: true,
              completedAt: new Date(),
              revision,
              sessionGeneration: session.sessionGeneration,
            },
          });
        });

        await redis.eval(ACK_LUA, 2, hashKey, DIRTY_PROGRESS_ZSET_KEY, String(revision));
      }

      return {
        duplicate: false,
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
