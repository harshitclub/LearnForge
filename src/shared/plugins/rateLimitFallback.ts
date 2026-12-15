import type { FastifyReply, FastifyRequest } from "fastify";
import { getRedisCache } from "../../infra/redisCache.js";
import { AppError } from "../errors/AppError.js";

interface BucketEntry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, BucketEntry>();

/**
 * In-memory fallback rate limiter for sensitive authentication routes.
 * Only enforces when Redis Cache is unavailable (`status !== "ready"`),
 * ensuring a Redis outage never allows unlimited brute-force attempts.
 */
export function authRateLimitFallback(maxRequests: number, windowMs: number) {
  return async function fallbackLimiter(
    req: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const redis = getRedisCache();
    if (redis.status === "ready") {
      return; // Primary Redis @fastify/rate-limit handles enforcement
    }

    const now = Date.now();
    const key = `${req.routeOptions?.url ?? req.url}:${req.ip}`;
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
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

    if (buckets.size > 10_000) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }
  };
}
