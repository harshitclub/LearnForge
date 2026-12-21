import { Queue } from "bullmq";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { getRedisQueue } from "../../infra/redisQueue.js";

export const EMAIL_QUEUE_NAME = "email-delivery";
export const BULK_CSV_QUEUE_NAME = "bulk-csv-import";
export const CERTIFICATE_QUEUE_NAME = "certificate-generation";

interface ClaimedOutboxRow {
  id: string;
  organization_id: string | null;
  event_type: string;
  payload: unknown;
  attempts: number;
}

export function getQueueForEvent(eventType: string): string | null {
  switch (eventType) {
    case "SEND_REMINDER_EMAIL":
    case "SEND_CERTIFICATE_EMAIL":
    case "SEND_INVITE_EMAIL":
    case "SEND_VERIFICATION_EMAIL":
    case "SEND_PASSWORD_RESET_EMAIL":
      return EMAIL_QUEUE_NAME;
    case "PROCESS_BULK_CSV_IMPORT":
      return BULK_CSV_QUEUE_NAME;
    case "GENERATE_CERTIFICATE_PDF":
      return CERTIFICATE_QUEUE_NAME;
    default:
      return null;
  }
}

export class OutboxDispatcher {
  private readonly queues = new Map<string, Queue>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private activeDispatch: Promise<unknown> | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly workerId: string,
  ) {}

  private getQueue(name: string): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, {
        connection: getRedisQueue() as never,
      });
      this.queues.set(name, q);
    }
    return q;
  }

  /**
   * Claims a batch of PENDING or lease-expired PROCESSING events via SKIP LOCKED,
   * then enqueues them to BullMQ outside the PostgreSQL transaction.
   */
  async dispatchOnce(batchSize = 25): Promise<{
    claimed: number;
    dispatched: number;
    failed: number;
  }> {
    const rows = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      return tx.$queryRaw<ClaimedOutboxRow[]>`
        WITH picked AS (
          SELECT id
          FROM "OutboxEvent"
          WHERE (
            (status = 'PENDING' AND next_attempt_at <= NOW())
            OR (status = 'PROCESSING' AND lease_expires_at <= NOW())
          )
          ORDER BY created_at ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "OutboxEvent" o
        SET
          status = 'PROCESSING',
          claimed_at = NOW(),
          claimed_by = ${this.workerId},
          lease_expires_at = NOW() + INTERVAL '30 seconds',
          attempts = o.attempts + 1
        FROM picked
        WHERE o.id = picked.id
        RETURNING o.id, o.organization_id, o.event_type, o.payload, o.attempts
      `;
    });

    let dispatched = 0;
    let failed = 0;

    for (const row of rows) {
      const queueName = getQueueForEvent(row.event_type);
      if (!queueName) {
        await this.markFailedPermanent(row.id, `Unknown eventType: ${row.event_type}`);
        failed++;
        continue;
      }

      try {
        const queue = this.getQueue(queueName);
        // Colon-free deterministic jobId required by BullMQ
        const jobId = `outbox-${row.id}`;
        await queue.add(
          row.event_type,
          {
            outboxEventId: row.id,
            organizationId: row.organization_id,
            eventType: row.event_type,
            payload: row.payload,
          },
          {
            jobId,
            attempts: 5,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: 500,
            removeOnFail: 1000,
          },
        );

        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
          await tx.outboxEvent.updateMany({
            where: { id: row.id, claimedBy: this.workerId },
            data: {
              status: "DISPATCHED",
              dispatchedAt: new Date(),
              leaseExpiresAt: null,
              lastError: null,
            },
          });
        });
        dispatched++;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : "Failed to enqueue job";
        const delaySec = Math.min(300, Math.pow(2, Math.min(8, row.attempts)));
        const nextAttempt = new Date(Date.now() + delaySec * 1000);
        const terminal = row.attempts >= 10;

        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
          await tx.outboxEvent.updateMany({
            where: { id: row.id, claimedBy: this.workerId },
            data: {
              status: terminal ? "FAILED" : "PENDING",
              nextAttemptAt: nextAttempt,
              leaseExpiresAt: null,
              lastError: msg.slice(0, 500),
            },
          });
        });
      }
    }

    return { claimed: rows.length, dispatched, failed };
  }

  private async markFailedPermanent(id: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      await tx.outboxEvent.update({
        where: { id },
        data: { status: "FAILED", lastError: reason, leaseExpiresAt: null },
      });
    });
  }

  startPolling(intervalMs = 2000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      const p = this.dispatchOnce()
        .catch((err) => console.error("Outbox dispatch error:", err))
        .finally(() => {
          this.running = false;
          if (this.activeDispatch === p) {
            this.activeDispatch = null;
          }
        });
      this.activeDispatch = p;
    }, intervalMs);
  }

  async stop(timeoutMs = 5000): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeDispatch) {
      await Promise.race([
        this.activeDispatch,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
    await Promise.allSettled([...this.queues.values()].map((q) => q.close()));
    this.queues.clear();
  }
}
