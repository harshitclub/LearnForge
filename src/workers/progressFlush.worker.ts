import type { PrismaClient } from "../generated/prisma/client.js";
import { getRedisCache } from "../infra/redisCache.js";
import { DIRTY_PROGRESS_ZSET_KEY } from "../modules/progress/luaScripts.js";
import { flushProgress } from "../modules/progress/persist.js";

export async function flushDirtyProgressBatch(_prisma: PrismaClient, batchSize = 50) {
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
  for (const key of keys) {
    if (await flushProgress(key)) flushed++;
    else
      await redis.eval(
        "if redis.call('EXISTS',KEYS[1]) == 0 then return redis.call('ZREM',KEYS[2],KEYS[1]) end return 0",
        2,
        key,
        DIRTY_PROGRESS_ZSET_KEY,
      );
  }
  return { scanned: keys.length, flushed };
}
