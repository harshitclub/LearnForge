import { getEnv } from "../infra/env.js";
import { closePrisma, initWorkerPrisma } from "../infra/prisma.js";
import { closeRedisCache } from "../infra/redisCache.js";
import { closeRedisQueue, getRedisQueue } from "../infra/redisQueue.js";

getEnv();

async function startWorker() {
  const prisma = initWorkerPrisma();
  await prisma.$queryRaw`SELECT 1`;
  const queueRedis = getRedisQueue();
  if (queueRedis.status === "wait") await queueRedis.connect();
  await queueRedis.ping();
  console.log("BullMQ worker bootstrap ready (Day 1 skeleton).");
}

async function shutdown(signal: string) {
  console.log(`Worker shutting down on ${signal}...`);
  await Promise.allSettled([
    closePrisma(),
    closeRedisCache(),
    closeRedisQueue(),
  ]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

startWorker().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});
