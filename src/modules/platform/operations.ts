import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { Queue } from "bullmq";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { withSuperAdminBypassTx as platform } from "../../infra/prisma.js";
import { getRedisCache } from "../../infra/redisCache.js";
import { getRedisQueue } from "../../infra/redisQueue.js";
import { getInternalS3 } from "../../infra/storage.js";
import { getEnv } from "../../infra/env.js";
import { authenticateAuthoritative } from "../../shared/plugins/auth.js";
import {
  ConflictError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import {
  EMAIL_QUEUE_NAME,
  CERTIFICATE_QUEUE_NAME,
  BULK_CSV_QUEUE_NAME,
  getQueueForEvent,
} from "../../shared/outbox/dispatcher.js";
import { superOnly, params } from "./governance.js";
const names = [
  EMAIL_QUEUE_NAME,
  CERTIFICATE_QUEUE_NAME,
  BULK_CSV_QUEUE_NAME,
] as const;
async function check(fn: () => Promise<unknown>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 3000);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
async function usingQueue<T>(name: string, fn: (q: Queue) => Promise<T>) {
  const q = new Queue(name, {
    connection: getRedisQueue() as never,
    skipWaitingForReady: true,
  });
  q.on("error", () => {});
  try {
    return await fn(q);
  } finally {
    await q.close();
  }
}
const maintenance = z.strictObject({
  message: z.string().trim().min(3).max(300),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
});
export function operationsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>(),
    preHandler = superOnly;
  r.get("/maintenance", { preHandler: [authenticateAuthoritative] }, () =>
    platform((tx) =>
      tx.maintenanceWindow.findMany({
        where: { cancelledAt: null, endsAt: { gt: new Date() } },
        orderBy: { startsAt: "asc" },
        take: 5,
      }),
    ),
  );
  r.post(
    "/platform/maintenance",
    { preHandler, schema: { body: maintenance } },
    (req) =>
      platform(async (tx) => {
        const { message } = req.body,
          startsAt = new Date(req.body.startsAt),
          endsAt = new Date(req.body.endsAt);
        if (startsAt.getTime() < Date.now() || startsAt >= endsAt)
          throw new ValidationError(
            "Choose a future window with an end after its start.",
          );
        await tx.$executeRaw`LOCK TABLE "MaintenanceWindow" IN SHARE ROW EXCLUSIVE MODE`;
        if (
          await tx.maintenanceWindow.findFirst({
            where: {
              cancelledAt: null,
              startsAt: { lt: endsAt },
              endsAt: { gt: startsAt },
            },
          })
        )
          throw new ConflictError(
            "OVERLAP",
            "Another maintenance window overlaps these times.",
          );
        const window = await tx.maintenanceWindow.create({
          data: { message, startsAt, endsAt },
        });
        await tx.auditLog.create({
          data: {
            actorId: req.actor!.userId,
            action: "MAINTENANCE_SCHEDULED",
            targetType: "MaintenanceWindow",
            targetId: window.id,
          },
        });
        return window;
      }),
  );
  r.delete(
    "/platform/maintenance/:id",
    { preHandler, schema: { params } },
    (req) =>
      platform(async (tx) => {
        const { count } = await tx.maintenanceWindow.updateMany({
          where: {
            id: req.params.id,
            cancelledAt: null,
            endsAt: { gt: new Date() },
          },
          data: { cancelledAt: new Date() },
        });
        if (!count)
          throw new ConflictError(
            "WINDOW_CLOSED",
            "This window has already ended or been cancelled.",
          );
        await tx.auditLog.create({
          data: {
            actorId: req.actor!.userId,
            action: "MAINTENANCE_CANCELLED",
            targetType: "MaintenanceWindow",
            targetId: req.params.id,
          },
        });
        return { count };
      }),
  );
  r.get("/platform/operations", { preHandler }, async () => {
    const cache = getRedisCache(),
      redis = getRedisQueue();
    const [cacheUp, queueUp, storageUp, worker] = await Promise.all([
      check(() => cache.ping()),
      check(() => redis.ping()),
      check(() =>
        getInternalS3().send(
          new HeadBucketCommand({ Bucket: getEnv().S3_BUCKET }),
          { abortSignal: AbortSignal.timeout(2500) },
        ),
      ),
      check(async () => {
        if (!(await redis.get("lms:worker:heartbeat"))) throw Error();
      }),
    ]);
    const jobs = queueUp
      ? await Promise.all(
          names.map((name) =>
            usingQueue(name, async (q) => {
              const counts = await q.getJobCounts(
                "waiting",
                "active",
                "delayed",
                "failed",
              );
              const failed = await q.getFailed(0, 19);
              return {
                name,
                counts,
                failed: failed.flatMap((j) =>
                  j.id?.startsWith("outbox-")
                    ? [
                        {
                          id: j.id.slice(7),
                          name: j.name,
                          attempts: j.attemptsMade,
                        },
                      ]
                    : [],
                ),
              };
            }),
          ),
        )
      : [];
    const summary = await platform(async (tx) => {
      const failed = await tx.outboxEvent.findMany({
        where: { status: "FAILED" },
        select: { id: true, eventType: true, attempts: true },
        take: 50,
        orderBy: { createdAt: "desc" },
      });
      const pending = await tx.outboxEvent.count({
        where: { status: "PENDING" },
      });
      const media = await tx.video.aggregate({
        _sum: { sizeBytes: true },
        where: { status: "READY" },
      });
      const storage = await tx.$queryRaw<
        { name: string; bytes: string }[]
      >`SELECT o.name,sum(v.size_bytes)::text AS bytes FROM "Organization" o JOIN (
 SELECT DISTINCT a.organization_id,cv.video_id FROM "OrganizationCourseAccess" a JOIN "CourseVersion" c ON c.course_id=a.course_id AND c.status='PUBLISHED'
 JOIN "CourseVersionVideo" cv ON cv.course_version_id=c.id WHERE a.expires_at IS NULL OR a.expires_at>now()
 ) x ON x.organization_id=o.id JOIN "Video" v ON v.id=x.video_id GROUP BY o.id,o.name ORDER BY sum(v.size_bytes) DESC LIMIT 50`;
      const windows = await tx.maintenanceWindow.findMany({
        where: { cancelledAt: null, endsAt: { gt: new Date() } },
        orderBy: { startsAt: "asc" },
      });
      return {
        failed: failed.map((row) => ({
          ...row,
          retryable: !!getQueueForEvent(row.eventType),
        })),
        pending,
        storage,
        videoBytes: String(media._sum.sizeBytes ?? 0),
        windows,
      };
    });
    return {
      ...summary,
      jobs,
      services: {
        PostgreSQL: true,
        Cache: cacheUp,
        Queue: queueUp,
        Storage: storageUp,
        Worker: worker,
      },
    };
  });
  r.post(
    "/platform/operations/:id/retry",
    {
      preHandler,
      schema: {
        params,
        body: z.strictObject({ source: z.enum(["dispatch", ...names]) }),
      },
    },
    async (req) => {
      const id = req.params.id,
        actorId = req.actor!.userId,
        source = req.body.source;
      const event = await platform((tx) =>
        tx.outboxEvent.findUnique({
          where: { id },
          select: { eventType: true, status: true, organizationId: true },
        }),
      );
      const queue = event && getQueueForEvent(event.eventType);
      if (!event || !queue) throw new ValidationError("Unsupported event.");
      const record = {
        actorId,
        organizationId: event.organizationId,
        targetType: "OutboxEvent",
        targetId: id,
      };
      if (source === "dispatch")
        return platform(async (tx) => {
          const updated = await tx.outboxEvent.updateMany({
            where: { id, status: "FAILED" },
            data: {
              status: "PENDING",
              nextAttemptAt: new Date(),
              attempts: 0,
              claimedBy: null,
              claimedAt: null,
              leaseExpiresAt: null,
              lastError: null,
            },
          });
          if (!updated.count)
            throw new ConflictError(
              "ALREADY_HANDLED",
              "Dispatch is no longer failed.",
            );
          await tx.auditLog.create({
            data: { ...record, action: "DISPATCH_RETRIED" },
          });
          return updated;
        });
      if (source !== queue || event.status !== "DISPATCHED")
        throw new ConflictError(
          "INVALID_QUEUE",
          "Not a dispatched job in this queue.",
        );
      return usingQueue(source, async (q) => {
        const job = await q.getJob("outbox-" + id);
        if (!job || !(await job.isFailed()))
          throw new ConflictError("JOB_CHANGED", "Job is no longer failed.");
        await platform((tx) =>
          tx.auditLog.create({
            data: { ...record, action: "JOB_RETRY_REQUESTED" },
          }),
        );
        await job.retry("failed");
        await platform((tx) =>
          tx.auditLog.create({ data: { ...record, action: "JOB_REQUEUED" } }),
        );
        return { count: 1 };
      });
    },
  );
}
