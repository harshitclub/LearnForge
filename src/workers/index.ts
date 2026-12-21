import { processExport } from "../modules/platform/analytics.js";
import { scheduleReminders } from "../modules/notifications/reminders.js";
import { processAssignments } from "./assignment.worker.js";
import { randomUUID } from "node:crypto";
import { getEnv } from "../infra/env.js";
import { closeMailer } from "../infra/mailer.js";
import { closePrisma, initWorkerPrisma } from "../infra/prisma.js";
import { getRedisCache, closeRedisCache } from "../infra/redisCache.js";
import { closeRedisQueue, getRedisQueue } from "../infra/redisQueue.js";
import { OutboxDispatcher } from "../shared/outbox/dispatcher.js";
import { createBulkCsvWorker } from "./bulkCsv.worker.js";
import { cleanupPendingSignups } from "../modules/auth/auth.service.js";
import {
  createCertificateWorker,
  recoverCertificateLeases,
} from "./certificate.worker.js";
import { createEmailWorker } from "./email.worker.js";
import { flushDirtyProgressBatch } from "./progressFlush.worker.js";

import Fastify from "fastify";
import { collectDefaultMetrics, Registry } from "prom-client";
const env = getEnv();
const metrics = Fastify();
const registry = new Registry();
collectDefaultMetrics({ register: registry });
metrics.get("/metrics", async (_req, reply) => {
  reply.type(registry.contentType);
  return registry.metrics();
});
let exporting: Promise<void> | undefined;
let assignments: Promise<void> | undefined;
let assignmentTimer: NodeJS.Timeout | undefined;
let stopping = false;
let pending: Promise<void> | undefined;
let nextCleanup = 0;
let nextReminder = 0;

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

  await metrics.listen({
    port: env.WORKER_METRICS_PORT,
    host: env.NODE_ENV === "production" ? "127.0.0.1" : env.HOST,
  });
  const tick = () => {
    if (pending || stopping) return;
    pending = (async () => {
      if (queueRedis.status === "ready")
        await queueRedis.set("lms:worker:heartbeat", workerId, "EX", 60);
      if (Date.now() >= nextCleanup) {
        await cleanupPendingSignups();
        nextCleanup = Date.now() + 86400000;
      }
      if (Date.now() >= nextReminder) {
        const count = await scheduleReminders(prisma);
        nextReminder = Date.now() + (count === 50 ? 0 : 60000);
      }
      await recoverCertificateLeases(prisma);
      const cache = getRedisCache();
      if (cache.status === "wait") await cache.connect();
      await flushDirtyProgressBatch(prisma, 50);
    })()
      .catch((err) => console.error("Worker maintenance failed", err))
      .finally(() => {
        pending = undefined;
      });
  };
  assignmentTimer = setInterval(() => {
    if (!stopping && !exporting)
      exporting = processExport(prisma)
        .catch((error) => console.error("Export processing failed", error))
        .finally(() => {
          exporting = undefined;
        });
    if (stopping || assignments) return;
    assignments = processAssignments(prisma)
      .catch((error) => console.error("Assignment processing failed", error))
      .finally(() => {
        assignments = undefined;
      });
  }, 2000);
  tick();
  flushTimer = setInterval(tick, 15000);

  console.log(`BullMQ workers + OutboxDispatcher started (${workerId}).`);
}

async function shutdown(signal: string) {
  console.log(`Worker shutting down on ${signal}...`);
  if (stopping) return;
  stopping = true;
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  clearInterval(assignmentTimer);
  await Promise.allSettled([
    exporting,
    assignments,
    dispatcher?.stop(),
    emailWorker?.close(),
    bulkCsvWorker?.close(),
    certificateWorker?.close(),
    pending,
    metrics.close(),
  ]);
  await Promise.allSettled([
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
