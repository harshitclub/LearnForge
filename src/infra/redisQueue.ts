import { Redis } from "ioredis";
import { getEnv } from "./env.js";

let queueClient: Redis | null = null;

export function getRedisQueue(): Redis {
  if (queueClient) return queueClient;
  const env = getEnv();
  // BullMQ requires maxRetriesPerRequest: null on blocking connections
  queueClient = new Redis(env.REDIS_QUEUE_URL, {
    maxRetriesPerRequest: null,
    connectTimeout: 5000,
    lazyConnect: true,
  });
  return queueClient;
}

export async function closeRedisQueue(): Promise<void> {
  if (!queueClient) return;
  await queueClient.quit();
  queueClient = null;
}
