import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { NotFoundError } from "../../shared/errors/AppError.js";
import { pageQuery } from "../../shared/pagination.js";
import { search } from "./search.js";

const params = z.strictObject({ id: z.uuid() });
function page(cursor?: string) {
  return {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  };
}
function results<T extends { id: string }>(items: T[], limit: number) {
  return {
    items: items.slice(0, limit),
    nextCursor: items.length > limit ? items[limit - 1]!.id : null,
  };
}
export async function notificationRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const preHandler = [authenticateAuthoritative];
  r.get(
    "/search",
    {
      preHandler,
      schema: {
        querystring: z.strictObject({ q: z.string().trim().min(2).max(80) }),
      },
    },
    (req) => search(req.actor!, req.query.q),
  );
  r.get("/notifications/unread", { preHandler }, (req) => {
    const { organizationId, userId } = req.actor!;
    return withTenantTx(organizationId, async (tx) => ({
      count: await tx.notification.count({
        where: { organizationId, userId, readAt: null },
      }),
    }));
  });
  r.get(
    "/notifications",
    { preHandler, schema: { querystring: pageQuery } },
    (req) => {
      const { organizationId, userId } = req.actor!,
        { cursor, limit } = req.query;
      return withTenantTx(organizationId, async (tx) =>
        results(
          await tx.notification.findMany({
            where: { organizationId, userId },
            select: {
              id: true,
              message: true,
              kind: true,
              createdAt: true,
              readAt: true,
            },
            ...page(cursor),
            take: limit + 1,
          }),
          limit,
        ),
      );
    },
  );
  r.patch(
    "/notifications/read",
    {
      preHandler,
      schema: {
        body: z.union([params, z.strictObject({ all: z.literal(true) })]),
      },
    },
    (req) => {
      const { organizationId, userId } = req.actor!,
        body = req.body;
      return withTenantTx(organizationId, (tx) =>
        tx.notification.updateMany({
          where: {
            organizationId,
            userId,
            readAt: null,
            ...("id" in body ? { id: body.id } : {}),
          },
          data: { readAt: new Date() },
        }),
      );
    },
  );
  r.post(
    "/support",
    {
      preHandler,
      schema: {
        body: z.strictObject({
          subject: z.string().trim().min(3).max(120),
          message: z.string().trim().min(10).max(3000),
        }),
      },
    },
    async (req, reply) => {
      const { organizationId, userId } = req.actor!;
      const created = await withTenantTx(organizationId, async (tx) => {
        const ticket = await tx.supportRequest.create({
          data: { organizationId, userId, ...req.body },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            organizationId,
            actorId: userId,
            targetId: ticket.id,
            targetType: "SupportRequest",
            action: "SUPPORT_CREATED",
          },
        });
        return ticket;
      });
      return reply.code(201).send(created);
    },
  );
  r.get(
    "/support",
    {
      preHandler,
      schema: {
        querystring: pageQuery.extend({
          scope: z.enum(["mine", "open", "resolved"]).default("mine"),
        }),
      },
    },
    (req) => {
      const { organizationId, userId, role } = req.actor!,
        { cursor, limit, scope } = req.query;
      const queue = role === "SUPER_ADMIN" && scope !== "mine";
      const list = async (tx: TxClient) =>
        results(
          await tx.supportRequest.findMany({
            where: queue
              ? { resolvedAt: scope === "open" ? null : { not: null } }
              : { organizationId, userId },
            ...page(cursor),
            take: limit + 1,
            select: {
              id: true,
              subject: true,
              message: true,
              createdAt: true,
              resolvedAt: true,
              response: true,
              user: queue
                ? {
                    select: {
                      fullName: true,
                      organization: { select: { name: true } },
                    },
                  }
                : false,
            },
          }),
          limit,
        );
      return queue
        ? withSuperAdminBypassTx(list)
        : withTenantTx(organizationId, list);
    },
  );
  r.patch(
    "/support/:id/resolve",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params,
        body: z.strictObject({ response: z.string().trim().min(3).max(3000) }),
      },
    },
    (req) =>
      withSuperAdminBypassTx(async (tx) => {
        const { id } = req.params,
          resolvedAt = new Date();
        const [ticket] = await tx.supportRequest.updateManyAndReturn({
          where: { id, resolvedAt: null },
          data: { resolvedAt, response: req.body.response },
        });
        if (!ticket)
          throw new NotFoundError("NO_OPEN_REQUEST", "Open request not found");
        const { organizationId, userId } = ticket;
        await tx.auditLog.create({
          data: {
            organizationId,
            actorId: req.actor!.userId,
            targetId: id,
            targetType: "SupportRequest",
            action: "SUPPORT_RESOLVED",
          },
        });
        await tx.notification.create({
          data: {
            organizationId,
            userId,
            sourceId: id,
            kind: "SUPPORT",
            generation: resolvedAt,
            message: "Support replied · " + ticket.subject,
          },
        });
        return { id };
      }),
  );
}
