import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../errors/AppError.js";

interface BucketEntry {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS = 10_000;
const buckets = new Map<string, BucketEntry>();

function evictBucketsIfNeeded(now: number): void {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [k, v] of buckets.entries()) {
    if (v.resetAt <= now) buckets.delete(k);
  }
  while (buckets.size >= MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }
}

/**
 * Defense-in-depth in-memory sliding-window rate limiter for sensitive auth routes.
 * Always enforces a local per-instance cap even if Redis is connected-but-failing
 * (`skipOnError: true`), with bounded Map memory.
 */
export function authRateLimitFallback(maxRequests: number, windowMs: number) {
  return async function fallbackLimiter(
    req: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const now = Date.now();
    const key = `${req.routeOptions?.url ?? req.url}:${req.ip}`;
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      evictBucketsIfNeeded(now);
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }

    existing.count += 1;
    if (existing.count > maxRequests) {
      throw new AppError(
        429,
        "RATE_LIMIT_EXCEEDED",
        "Too many authentication attempts; please try again later",
      );
    }
  };
}
