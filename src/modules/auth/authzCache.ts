import { getPrisma } from "../../infra/prisma.js";
import { getRedisCache } from "../../infra/redisCache.js";
import type { ActorRole } from "../../shared/plugins/tenant.js";

const AUTHZ_TTL_SECONDS = 60;
const INVALIDATION_TOMBSTONE_TTL_SECONDS = 120;

export interface CachedUserAuthz {
  status: "PENDING_VERIFICATION" | "ACTIVE" | "DISABLED";
  role: ActorRole;
  tokenVersion: number;
  organizationId: string;
  mfaEnabled: boolean;
}

export interface CachedOrgAuthz {
  status: "ACTIVE" | "SUSPENDED";
}

const userKey = (userId: string) => `v1:authz:user:${userId}`;
const userInvKey = (userId: string) => `v1:authz:user:inv:${userId}`;
const orgKey = (orgId: string) => `v1:authz:org:${orgId}`;
const orgInvKey = (orgId: string) => `v1:authz:org:inv:${orgId}`;

// Atomic Lua script: only populate cache if no invalidation occurred at or after `readStartedAtMs`.
const SET_IF_NOT_INVALIDATED_LUA = `
  local inv = redis.call('GET', KEYS[2])
  if inv and tonumber(inv) >= tonumber(ARGV[2]) then
    return 0
  end
  redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
  return 1
`;

async function safeRedisGet(key: string): Promise<string | null> {
  try {
    const redis = getRedisCache();
    if (redis.status === "wait") await redis.connect();
    return await redis.get(key);
  } catch {
    return null;
  }
}

async function safeVersionedCacheSet(
  dataKey: string,
  invKey: string,
  value: string,
  readStartedAtMs: number,
): Promise<void> {
  try {
    const redis = getRedisCache();
    if (redis.status === "wait") await redis.connect();
    await redis.eval(
      SET_IF_NOT_INVALIDATED_LUA,
      2,
      dataKey,
      invKey,
      value,
      String(readStartedAtMs),
      String(AUTHZ_TTL_SECONDS),
    );
  } catch {
    // Graceful degradation: Postgres remains authoritative
  }
}

export async function invalidateUserAuthz(userId: string): Promise<void> {
  try {
    const redis = getRedisCache();
    if (redis.status === "wait") await redis.connect();
    const nowMs = String(Date.now());
    await redis
      .multi()
      .set(userInvKey(userId), nowMs, "EX", INVALIDATION_TOMBSTONE_TTL_SECONDS)
      .del(userKey(userId))
      .exec();
  } catch {
    // Bounded staleness <= 60s on transient Redis error; sensitive routes query DB directly
  }
}

export async function invalidateOrgAuthz(orgId: string): Promise<void> {
  try {
    const redis = getRedisCache();
    if (redis.status === "wait") await redis.connect();
    const nowMs = String(Date.now());
    await redis
      .multi()
      .set(orgInvKey(orgId), nowMs, "EX", INVALIDATION_TOMBSTONE_TTL_SECONDS)
      .del(orgKey(orgId))
      .exec();
  } catch {
    // Bounded staleness <= 60s on transient Redis error; sensitive routes query DB directly
  }
}

export async function getUserAuthzState(
  userId: string,
  forceAuthoritative = false,
): Promise<CachedUserAuthz | null> {
  if (!forceAuthoritative) {
    const cached = await safeRedisGet(userKey(userId));
    if (cached) {
      try {
        return JSON.parse(cached) as CachedUserAuthz;
      } catch {
        // fall through to DB
      }
    }
  }

  const readStartedAtMs = Date.now();
  const prisma = getPrisma();
  const user = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    return tx.user.findUnique({
      where: { id: userId },
      select: {
        status: true,
        role: true,
        tokenVersion: true,
        organizationId: true,
        mfaEnabled: true,
      },
    });
  });

  if (!user) return null;

  const state: CachedUserAuthz = {
    status: user.status,
    role: user.role,
    tokenVersion: user.tokenVersion,
    organizationId: user.organizationId,
    mfaEnabled: user.mfaEnabled,
  };

  await safeVersionedCacheSet(
    userKey(userId),
    userInvKey(userId),
    JSON.stringify(state),
    readStartedAtMs,
  );
  return state;
}

export async function getOrgAuthzState(
  orgId: string,
  forceAuthoritative = false,
): Promise<CachedOrgAuthz | null> {
  if (!forceAuthoritative) {
    const cached = await safeRedisGet(orgKey(orgId));
    if (cached) {
      try {
        return JSON.parse(cached) as CachedOrgAuthz;
      } catch {
        // fall through to DB
      }
    }
  }

  const readStartedAtMs = Date.now();
  const org = await getPrisma().organization.findUnique({
    where: { id: orgId },
    select: { status: true },
  });

  if (!org) return null;

  const state: CachedOrgAuthz = { status: org.status };
  await safeVersionedCacheSet(
    orgKey(orgId),
    orgInvKey(orgId),
    JSON.stringify(state),
    readStartedAtMs,
  );
  return state;
}
