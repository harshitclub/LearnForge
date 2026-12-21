import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { hashPassword, verifyPassword } from "../../infra/crypto.js";
import { withTenantTx, type TxClient } from "../../infra/prisma.js";
import {
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import { authenticateAuthoritative } from "../../shared/plugins/auth.js";
import { authRateLimitFallback } from "../../shared/plugins/rateLimitFallback.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";
import { invalidateUserAuthz } from "./authzCache.js";
import { getProfile } from "./auth.service.js";
import { lockAccount } from "./session.js";
import { loginBodySchema } from "./auth.schemas.js";

const profile = z
  .strictObject({
    fullName: z.string().trim().min(2).max(120).optional(),
    trainingAnnouncements: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0);
const password = z.strictObject({
  currentPassword: loginBodySchema.shape.password,
  newPassword: loginBodySchema.shape.password,
});
const success = z.object({ ok: z.literal(true) });

async function audit(
  tx: TxClient,
  actor: AuthenticatedActor,
  action: string,
  changes: string[] = [],
) {
  await tx.auditLog.create({
    data: {
      actorId: actor.userId,
      organizationId: actor.organizationId,
      targetId: actor.userId,
      targetType: "User",
      action,
      metadata: { changes },
    },
  });
}

async function changePassword(
  actor: AuthenticatedActor,
  body: z.infer<typeof password>,
) {
  const { organizationId, userId } = actor;
  const user = await withTenantTx(organizationId, (tx) =>
    tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, tokenVersion: true },
    }),
  );
  if (!(await verifyPassword(user.passwordHash, body.currentPassword)))
    throw new UnauthorizedError(
      "WRONG_PASSWORD",
      "Current password is incorrect.",
    );
  if (body.currentPassword === body.newPassword)
    throw new ValidationError("Choose a different password.");
  const passwordHash = await hashPassword(body.newPassword);
  await withTenantTx(organizationId, async (tx) => {
    if ((await lockAccount(tx, userId)) !== user.tokenVersion)
      throw new UnauthorizedError("TOKEN_REVOKED", "Sign in again.");
    await tx.user.update({
      where: { id: userId },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    });
    const now = new Date();
    await tx.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: now },
    });
    await tx.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    await audit(tx, actor, "PASSWORD_CHANGED");
  });
  await invalidateUserAuthz(userId);
}

export function accountRoutes(
  app: FastifyInstance,
  clearCookie: (reply: FastifyReply) => void,
) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const preHandler = [authenticateAuthoritative];
  r.patch(
    "/auth/me",
    { preHandler, schema: { body: profile } },
    async (req) => {
      const actor = req.actor!;
      await withTenantTx(actor.organizationId, async (tx) => {
        await tx.user.update({ where: { id: actor.userId }, data: req.body });
        await audit(tx, actor, "ACCOUNT_UPDATED", Object.keys(req.body));
      });
      return getProfile(actor);
    },
  );
  r.post(
    "/auth/change-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      preHandler: [...preHandler, authRateLimitFallback(5, 60000)],
      schema: { body: password, response: { 200: success } },
    },
    async (req, reply) => {
      await changePassword(req.actor!, req.body);
      clearCookie(reply);
      return { ok: true as const };
    },
  );
  r.get(
    "/auth/sessions",
    {
      preHandler,
      schema: {
        response: {
          200: z.array(
            z.object({
              id: z.string(),
              device: z.string(),
              lastRefreshedAt: z.string(),
              current: z.boolean(),
            }),
          ),
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = req.actor!;
      const sessions = await withTenantTx(actor.organizationId, (tx) =>
        tx.refreshToken.findMany({
          where: {
            userId: actor.userId,
            usedAt: null,
            revokedAt: null,
            expiresAt: { gt: new Date() },
          },
          select: { familyId: true, device: true, createdAt: true },
          orderBy: { createdAt: "desc" },
        }),
      );
      return sessions.map((row) => ({
        id: row.familyId,
        current: req.sessionId === row.familyId,
        device: row.device,
        lastRefreshedAt: row.createdAt.toISOString(),
      }));
    },
  );
  r.delete(
    "/auth/sessions/:id",
    {
      preHandler,
      schema: {
        params: z.strictObject({ id: z.string().uuid() }),
        response: { 200: success },
      },
    },
    async (req, reply) => {
      const actor = req.actor!,
        familyId = req.params.id;
      await withTenantTx(actor.organizationId, async (tx) => {
        await lockAccount(tx, actor.userId);
        const revoked = await tx.refreshToken.updateMany({
          where: { userId: actor.userId, familyId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        if (!revoked.count)
          throw new NotFoundError(
            "SESSION_NOT_FOUND",
            "Session no longer available.",
          );
        await audit(tx, actor, "SESSION_REVOKED");
      });
      if (req.sessionId === familyId) clearCookie(reply);
      return { ok: true as const };
    },
  );
}
