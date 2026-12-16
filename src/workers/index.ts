import { randomUUID } from "node:crypto";
import { getEnv } from "../infra/env.js";
import { closeMailer } from "../infra/mailer.js";
import { closePrisma, initWorkerPrisma } from "../infra/prisma.js";
import { closeRedisCache } from "../infra/redisCache.js";
import { closeRedisQueue, getRedisQueue } from "../infra/redisQueue.js";
import { OutboxDispatcher } from "../shared/outbox/dispatcher.js";
import { createBulkCsvWorker } from "./bulkCsv.worker.js";
import { createCertificateWorker } from "./certificate.worker.js";
import { createEmailWorker } from "./email.worker.js";
import { flushDirtyProgressBatch } from "./progressFlush.worker.js";

getEnv();

const workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
let dispatcher: OutboxDispatcher | null = null;
let emailWorker: ReturnType<typeof createEmailWorker> | null = null;
let bulkCsvWorker: ReturnType<typeof createBulkCsvWorker> | null = null;
let certificateWorker: ReturnType<typeof createCertificateWorker> | null = null;
let flushTimer: NodeJS.Timeout | null = null;

async function startWorker() {
  const prisma = initWorkerPrisma();
  await prisma.$queryRaw`SELECT 1`;
  const queueRedis = getRedisQueue();
  if (queueRedis.status === "wait") await queueRedis.connect();
  await queueRedis.ping();

  dispatcher = new OutboxDispatcher(prisma, workerId);
  dispatcher.startPolling(2000);

  emailWorker = createEmailWorker(prisma);
  bulkCsvWorker = createBulkCsvWorker(prisma);
  certificateWorker = createCertificateWorker(prisma);

  flushTimer = setInterval(() => {
    void flushDirtyProgressBatch(prisma, 50).catch((err) =>
      console.error("Progress flush error:", err),
    );
  }, 15_000);

  console.log(`BullMQ workers + OutboxDispatcher started (${workerId}).`);
}

async function shutdown(signal: string) {
  console.log(`Worker shutting down on ${signal}...`);
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await Promise.allSettled([
    dispatcher?.stop(),
    emailWorker?.close(),
    bulkCsvWorker?.close(),
    certificateWorker?.close(),
    closeMailer(),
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
