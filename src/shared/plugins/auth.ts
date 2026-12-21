import type { FastifyReply, FastifyRequest } from "fastify";
import { getPrisma } from "../../infra/prisma.js";
import { verifyAccessJwt } from "../../infra/crypto.js";
import { getEnv } from "../../infra/env.js";
import {
  getOrgAuthzState,
  getUserAuthzState,
} from "../../modules/auth/authzCache.js";
import { ForbiddenError, UnauthorizedError } from "../errors/AppError.js";
import type { ActorRole, AuthenticatedActor } from "./tenant.js";

declare module "fastify" {
  interface FastifyRequest {
    actor?: AuthenticatedActor;
    sessionId?: string;
  }
}

function buildAuthHook(forceAuthoritative: boolean) {
  return async function authenticateHook(
    req: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      throw new UnauthorizedError("MISSING_TOKEN", "Missing Bearer token");
    }

    const token = header.slice("Bearer ".length).trim();
    if (!token) {
      throw new UnauthorizedError("MISSING_TOKEN", "Missing Bearer token");
    }

    let payload;
    try {
      payload = verifyAccessJwt(token);
    } catch {
      throw new UnauthorizedError(
        "INVALID_TOKEN",
        "Invalid or expired access token",
      );
    }

    const [userAuthz, orgAuthz, activeSession] = await Promise.all([
      getUserAuthzState(payload.sub, payload.orgId, forceAuthoritative),
      getOrgAuthzState(payload.orgId, forceAuthoritative),
      // Tokens issued before the session rollout expire in ten minutes.
      payload.sid
        ? getPrisma().refreshToken.findFirst({
            where: {
              userId: payload.sub,
              familyId: payload.sid,
              revokedAt: null,
              usedAt: null,
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          })
        : true,
    ]);

    if (!userAuthz || userAuthz.status !== "ACTIVE") {
      throw new ForbiddenError("USER_INACTIVE", "User account is not active");
    }

    if (!activeSession || userAuthz.tokenVersion !== payload.tv) {
      throw new UnauthorizedError("TOKEN_REVOKED", "Session has been revoked");
    }

    if (!orgAuthz || orgAuthz.status !== "ACTIVE") {
      throw new ForbiddenError(
        "ORG_SUSPENDED",
        "Organization is suspended or inactive",
      );
    }

    if (payload.sid) req.sessionId = payload.sid;
    req.actor = {
      userId: payload.sub,
      organizationId: userAuthz.organizationId,
      role: userAuthz.role,
    };
  };
}

/**
 * Standard authentication hook using 60s versioned Redis authz cache + DB fallback.
 */
export const authenticate = buildAuthHook(false);

/**
 * Authoritative authentication hook bypassing Redis cache for sensitive operations
 * (admin mutations, assessment start/submit, certificate download, playback creation).
 */
export const authenticateAuthoritative = buildAuthHook(true);

export function requireRole(...allowedRoles: ActorRole[]) {
  return async function roleGuard(
    req: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    if (!req.actor) {
      throw new UnauthorizedError();
    }
    if (!allowedRoles.includes(req.actor.role)) {
      throw new ForbiddenError(
        "INSUFFICIENT_ROLE",
        "You do not have permission to perform this action",
      );
    }
  };
}

/**
 * Validates Origin/Referer on cookie-authenticated endpoints (refresh, logout)
 * to prevent CSRF attacks.
 */
export async function verifyCookieCsrfOrigin(
  req: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const expectedOrigin = new URL(getEnv().FRONTEND_ORIGIN).origin;
  const origin = req.headers.origin;
  const referer = req.headers.referer;

  if (origin) {
    if (origin !== expectedOrigin) {
      throw new ForbiddenError(
        "CSRF_ORIGIN_MISMATCH",
        "Invalid request origin",
      );
    }
    return;
  }

  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (refOrigin !== expectedOrigin) {
        throw new ForbiddenError(
          "CSRF_ORIGIN_MISMATCH",
          "Invalid request referer",
        );
      }
      return;
    } catch {
      throw new ForbiddenError(
        "CSRF_ORIGIN_MISMATCH",
        "Invalid request referer",
      );
    }
  }

  throw new ForbiddenError(
    "CSRF_ORIGIN_MISSING",
    "Missing Origin or Referer header",
  );
}
