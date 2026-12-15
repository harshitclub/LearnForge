import { Redis } from "ioredis";
import { getEnv } from "./env.js";

let cacheClient: Redis | null = null;

export function getRedisCache(): Redis {
  if (cacheClient) return cacheClient;
  const env = getEnv();
  cacheClient = new Redis(env.REDIS_CACHE_URL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2000,
    commandTimeout: 1000,
    lazyConnect: true,
  });
  return cacheClient;
}

export async function closeRedisCache(): Promise<void> {
  if (!cacheClient) return;
  await cacheClient.quit();
  cacheClient = null;
}
