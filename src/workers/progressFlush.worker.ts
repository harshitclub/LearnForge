import type { PrismaClient } from "../generated/prisma/client.js";
import { getRedisCache } from "../infra/redisCache.js";
import {
  ACK_LUA,
  DIRTY_PROGRESS_ZSET_KEY,
} from "../modules/progress/luaScripts.js";

export async function flushDirtyProgressBatch(
  prisma: PrismaClient,
  batchSize = 50,
): Promise<{ scanned: number; flushed: number }> {
  const redis = getRedisCache();
  const keys = await redis.zrangebyscore(
    DIRTY_PROGRESS_ZSET_KEY,
    0,
    Date.now(),
    "LIMIT",
    0,
    batchSize,
  );

  let flushed = 0;

  for (const hashKey of keys) {
    const data = await redis.hgetall(hashKey);
    if (!data.organizationId || !data.userId || !data.courseVersionId || !data.videoId) {
      await redis.zrem(DIRTY_PROGRESS_ZSET_KEY, hashKey);
      continue;
    }

    const sessionGeneration = Number(data.sessionGeneration ?? 0);
    const revision = Number(data.revision ?? 0);
    const uniqueWatchedSecs = Number(data.uniqueWatchedSecs ?? 0);
    const lastPositionSecs = Number(data.lastPositionSecs ?? 0);
    const isCompleted = data.isCompleted === "1";
    const intervalsJson = data.intervals || "[]";

    // Fenced UPSERT: never allow a stale (sessionGeneration, revision) snapshot to overwrite newer DB state
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      await tx.$executeRaw`
        INSERT INTO "VideoProgress" (
          id,
          organization_id,
          user_id,
          course_version_id,
          video_id,
          watched_intervals,
          unique_watched_secs,
          last_position_secs,
          is_completed,
          completed_at,
          revision,
          session_generation,
          updated_at
        )
        VALUES (
          gen_random_uuid(),
          ${data.organizationId}::uuid,
          ${data.userId}::uuid,
          ${data.courseVersionId}::uuid,
          ${data.videoId}::uuid,
          ${intervalsJson}::jsonb,
          ${uniqueWatchedSecs},
          ${lastPositionSecs},
          ${isCompleted},
          ${isCompleted ? new Date() : null},
          ${revision},
          ${sessionGeneration},
          NOW()
        )
        ON CONFLICT (user_id, course_version_id, video_id)
        DO UPDATE SET
          watched_intervals = EXCLUDED.watched_intervals,
          unique_watched_secs = EXCLUDED.unique_watched_secs,
          last_position_secs = EXCLUDED.last_position_secs,
          is_completed = "VideoProgress".is_completed OR EXCLUDED.is_completed,
          completed_at = COALESCE("VideoProgress".completed_at, EXCLUDED.completed_at),
          revision = EXCLUDED.revision,
          session_generation = EXCLUDED.session_generation,
          updated_at = NOW()
        WHERE
          EXCLUDED.session_generation > "VideoProgress".session_generation
          OR (
            EXCLUDED.session_generation = "VideoProgress".session_generation
            AND EXCLUDED.revision > "VideoProgress".revision
          )
      `;
    });

    await redis.eval(
      ACK_LUA,
      2,
      hashKey,
      DIRTY_PROGRESS_ZSET_KEY,
      String(revision),
    );
    flushed++;
  }

  return { scanned: keys.length, flushed };
}
