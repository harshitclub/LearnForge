import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { withSuperAdminBypassTx as platform } from "../../infra/prisma.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { pageQuery } from "../../shared/pagination.js";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { lockAccount } from "../auth/session.js";
export const superOnly = [
  authenticateAuthoritative,
  requireRole("SUPER_ADMIN"),
];
export const params = z.strictObject({ id: z.uuid() });
export const query = pageQuery.extend({
  organizationId: z.uuid().optional(),
  q: z.string().trim().max(120).default(""),
});
export function page<T extends { id: string }>(items: T[], limit: number) {
  return {
    items: items.slice(0, limit),
    nextCursor: items.length > limit ? items[limit - 1]!.id : null,
  };
}
export function windowOf({
  cursor,
  limit,
}: {
  cursor?: string;
  limit: number;
}) {
  return {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  };
}
export function governanceRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>(),
    preHandler = superOnly;
  r.get(
    "/platform/users",
    {
      preHandler,
      schema: {
        querystring: query.extend({
          status: z
            .enum(["ACTIVE", "DISABLED", "PENDING_VERIFICATION"])
            .optional(),
          role: z.enum(["SUPER_ADMIN", "CLIENT_ADMIN", "EMPLOYEE"]).optional(),
        }),
      },
    },
    (req) =>
      platform(async (tx) => {
        const { q, organizationId, role, status, limit } = req.query,
          match = { contains: q, mode: "insensitive" as const };
        return page(
          await tx.user.findMany({
            ...windowOf(req.query),
            where: {
              role,
              status,
              organizationId,
              OR: [
                { fullName: match },
                { email: match },
                { organization: { name: match } },
              ],
            },
            select: {
              id: true,
              fullName: true,
              email: true,
              status: true,
              role: true,
              organizationId: true,
              organization: { select: { name: true, status: true } },
            },
          }),
          limit,
        );
      }),
  );
  r.get(
    "/platform/audit",
    { preHandler, schema: { querystring: query } },
    (req) =>
      platform(async (tx) => {
        const { q, organizationId, limit } = req.query,
          match = { contains: q, mode: "insensitive" as const };
        const events = await tx.auditLog.findMany({
          ...windowOf(req.query),
          where: {
            organizationId,
            OR: [
              { action: match },
              { targetType: match },
              { organization: { name: match } },
              ...(z.uuid().safeParse(q).success
                ? [{ actorId: q }, { targetId: q }]
                : []),
            ],
          },
          select: {
            id: true,
            action: true,
            createdAt: true,
            actorId: true,
            targetId: true,
            targetType: true,
            organization: { select: { name: true } },
          },
        });
        const users = await tx.user.findMany({
          where: { id: { in: events.map((e) => e.actorId) } },
          select: { id: true, email: true },
        });
        return page(
          events.map((e) => ({
            ...e,
            actor: users.find((u) => u.id === e.actorId)?.email,
          })),
          limit,
        );
      }),
  );
  r.get(
    "/platform/security",
    { preHandler, schema: { querystring: query } },
    (req) =>
      platform(async (tx) => {
        const { q, organizationId, limit } = req.query,
          match = { contains: q, mode: "insensitive" as const };
        // Return family IDs for revocation. Never return token hashes or raw credentials.
        const rows = await tx.refreshToken.findMany({
          ...windowOf(req.query),
          where: {
            usedAt: null,
            revokedAt: null,
            expiresAt: { gt: new Date() },
            user: {
              organizationId,
              OR: [
                { email: match },
                { fullName: match },
                { organization: { name: match } },
              ],
            },
          },
          select: {
            id: true,
            familyId: true,
            device: true,
            expiresAt: true,
            createdAt: true,
            user: {
              select: { email: true, organization: { select: { name: true } } },
            },
          },
        });
        return page(
          rows.map((s) => ({ ...s, current: s.familyId === req.sessionId })),
          limit,
        );
      }),
  );
  r.delete(
    "/platform/security/:id",
    { preHandler, schema: { params } },
    (req) =>
      platform(async (tx) => {
        const familyId = req.params.id;
        if (familyId === req.sessionId)
          throw new ConflictError(
            "CURRENT_SESSION",
            "Use Sign out for this session.",
          );
        const token = await tx.refreshToken.findFirst({
          where: { familyId },
          select: { userId: true, user: { select: { organizationId: true } } },
        });
        if (!token) throw new NotFoundError();
        await lockAccount(tx, token.userId);
        const { count } = await tx.refreshToken.updateMany({
          where: { familyId, userId: token.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        if (!count) throw new NotFoundError();
        await tx.auditLog.create({
          data: {
            organizationId: token.user.organizationId,
            actorId: req.actor!.userId,
            action: "PLATFORM_SESSION_ENDED",
            targetType: "User",
            targetId: token.userId,
          },
        });
        return { ended: true };
      }),
  );
}
