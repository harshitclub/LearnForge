import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import { DIRTY_PROGRESS_ZSET_KEY } from "../modules/progress/luaScripts.js";
import { getPrisma } from "./prisma.js";
import { getRedisCache } from "./redisCache.js";

export interface AppMetrics {
  registry: Registry;
  httpRequestsTotal: Counter<"method" | "route" | "status_code">;
  httpRequestDuration: Histogram<"method" | "route" | "status_code">;
  outboxBacklogGauge: Gauge<"status">;
  progressDirtyKeysGauge: Gauge<string>;
  progressOldestDirtyAgeGauge: Gauge<string>;
  certificateStatusGauge: Gauge<"status">;
}

export function createAppMetrics(): AppMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const httpRequestsTotal = new Counter({
    name: "http_requests_total",
    help: "Total HTTP requests",
    labelNames: ["method", "route", "status_code"] as const,
    registers: [registry],
  });

  const httpRequestDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: ["method", "route", "status_code"] as const,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [registry],
  });

  const outboxBacklogGauge = new Gauge({
    name: "outbox_backlog_events",
    help: "OutboxEvent rows by status",
    labelNames: ["status"] as const,
    registers: [registry],
  });

  const progressDirtyKeysGauge = new Gauge({
    name: "progress_buffer_dirty_keys",
    help: "Number of unflushed video progress keys in Redis dirty index",
    registers: [registry],
  });

  const progressOldestDirtyAgeGauge = new Gauge({
    name: "progress_buffer_oldest_dirty_age_seconds",
    help: "Age in seconds of the oldest unflushed video progress key",
    registers: [registry],
  });

  const certificateStatusGauge = new Gauge({
    name: "certificate_status_total",
    help: "Certificates grouped by lifecycle status",
    labelNames: ["status"] as const,
    registers: [registry],
  });

  return {
    registry,
    httpRequestsTotal,
    httpRequestDuration,
    outboxBacklogGauge,
    progressDirtyKeysGauge,
    progressOldestDirtyAgeGauge,
    certificateStatusGauge,
  };
}

export async function refreshOperationalGauges(metrics: AppMetrics): Promise<void> {
  try {
    const prisma = getPrisma();
    const [outboxGroups, certGroups] = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      return Promise.all([
        tx.outboxEvent.groupBy({
          by: ["status"],
          _count: { _all: true },
        }),
        tx.certificate.groupBy({
          by: ["status"],
          _count: { _all: true },
        }),
      ]);
    });

    for (const s of ["PENDING", "PROCESSING", "FAILED"] as const) {
      const found = outboxGroups.find((g) => g.status === s);
      metrics.outboxBacklogGauge.set({ status: s }, found?._count._all ?? 0);
    }

    for (const s of [
      "PENDING_GENERATION",
      "GENERATING",
      "ISSUED",
      "FAILED",
      "REVOKED",
    ] as const) {
      const found = certGroups.find((g) => g.status === s);
      metrics.certificateStatusGauge.set({ status: s }, found?._count._all ?? 0);
    }
  } catch {
    // Non-fatal: Prometheus scrape still returns process & HTTP metrics if DB is temporarily unreachable
  }

  try {
    const redis = getRedisCache();
    const [dirtyCount, oldest] = await Promise.all([
      redis.zcard(DIRTY_PROGRESS_ZSET_KEY),
      redis.zrange(DIRTY_PROGRESS_ZSET_KEY, 0, 0, "WITHSCORES"),
    ]);
    metrics.progressDirtyKeysGauge.set(dirtyCount);
    if (oldest.length >= 2) {
      const oldestScoreMs = Number(oldest[1]);
      const ageSecs = Math.max(0, Math.round((Date.now() - oldestScoreMs) / 1000));
      metrics.progressOldestDirtyAgeGauge.set(ageSecs);
    } else {
      metrics.progressOldestDirtyAgeGauge.set(0);
    }
  } catch {
    // Non-fatal during Redis outage
  }
}
