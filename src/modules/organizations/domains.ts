import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  withTenantTx,
  withSuperAdminBypassTx,
  type TxClient,
} from "../../infra/prisma.js";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";
import { domainSchema, orgIdParamsSchema } from "./organizations.schemas.js";
import { lockActiveOrg } from "./seatAllocator.js";

const path = "/organizations/:id/domains";
const entry = z.object({ id: z.string(), domain: z.string() });
const select = { id: true, domain: true } as const;
const params = orgIdParamsSchema.extend({ entryId: z.string().uuid() });
const admins = [
  authenticateAuthoritative,
  requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
];

async function record(
  tx: TxClient,
  actor: AuthenticatedActor,
  organizationId: string,
  domain: string,
  action: string,
) {
  await tx.auditLog.create({
    data: {
      organizationId,
      actorId: actor.userId,
      action: "ORGANIZATION_DOMAIN_" + action,
      targetType: "Organization",
      targetId: organizationId,
      metadata: { domain },
    },
  });
  return { success: true };
}

export async function domainRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get(
    "/domain-requests",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        response: {
          200: z.array(
            entry.extend({
              organization: z.object({ id: z.string(), name: z.string() }),
            }),
          ),
        },
      },
    },
    async () =>
      withSuperAdminBypassTx((tx) =>
        tx.domainRequest.findMany({
          select: {
            ...select,
            organization: { select: { id: true, name: true } },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 50,
        }),
      ),
  );
  r.get(
    path,
    {
      preHandler: admins,
      schema: {
        params: orgIdParamsSchema,
        response: {
          200: z.object({ approved: z.array(entry), pending: z.array(entry) }),
        },
      },
    },
    async (req) => {
      const organizationId = resolveTenantContext(req.actor!, req.params.id);
      const query = {
        where: { organizationId },
        select,
        orderBy: { domain: "asc" },
      } as const;
      return withTenantTx(organizationId, async (tx) => ({
        approved: await tx.organizationDomain.findMany(query),
        pending: await tx.domainRequest.findMany(query),
      }));
    },
  );
  r.post(
    path,
    {
      preHandler: admins,
      schema: {
        params: orgIdParamsSchema,
        body: z.strictObject({ domain: domainSchema }),
      },
    },
    async (req) => {
      const actor = req.actor!,
        organizationId = resolveTenantContext(actor, req.params.id),
        { domain } = req.body;
      return withTenantTx(organizationId, async (tx) => {
        await lockActiveOrg(tx, organizationId);
        if (await tx.organizationDomain.findUnique({ where: { domain } }))
          throw new ConflictError("DOMAIN_IN_USE", "Domain already approved.");
        const where = { organizationId };
        if (
          (await tx.organizationDomain.count({ where })) +
            (await tx.domainRequest.count({ where })) >=
          20
        )
          throw new ConflictError(
            "DOMAIN_LIMIT",
            "Up to 20 approved and pending domains are allowed.",
          );
        const result = await tx.domainRequest.createMany({
          data: [{ organizationId, domain }],
          skipDuplicates: true,
        });
        if (!result.count)
          throw new ConflictError("ALREADY_PENDING", "Domain already pending.");
        return record(tx, actor, organizationId, domain, "REQUESTED");
      });
    },
  );
  r.post(
    path + "/requests/:entryId/approve",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: { params },
    },
    async (req) => {
      const actor = req.actor!,
        organizationId = resolveTenantContext(actor, req.params.id);
      return withTenantTx(organizationId, async (tx) => {
        await lockActiveOrg(tx, organizationId);
        const where = { id: req.params.entryId, organizationId };
        const request = await tx.domainRequest.findFirst({ where });
        if (!request)
          throw new NotFoundError(
            "REQUEST_NOT_FOUND",
            "Request no longer available.",
          );
        const { domain } = request;
        const result = await tx.organizationDomain.createMany({
          data: [{ organizationId, domain }],
          skipDuplicates: true,
        });
        if (!result.count)
          throw new ConflictError(
            "DOMAIN_IN_USE",
            "Domain already approved. Dismiss this request.",
          );
        await tx.domainRequest.deleteMany({ where });
        return record(tx, actor, organizationId, domain, "APPROVED");
      });
    },
  );
  for (const pending of [true, false]) {
    r.delete(
      path + (pending ? "/requests" : "") + "/:entryId",
      { preHandler: admins, schema: { params } },
      async (req) => {
        const actor = req.actor!,
          organizationId = resolveTenantContext(actor, req.params.id);
        return withTenantTx(organizationId, async (tx) => {
          await lockActiveOrg(tx, organizationId);
          const where = { id: req.params.entryId, organizationId };
          const row = pending
            ? await tx.domainRequest.findFirst({ where })
            : await tx.organizationDomain.findFirst({ where });
          if (!row)
            throw new NotFoundError(
              "DOMAIN_NOT_FOUND",
              "Domain no longer available.",
            );
          if (pending) await tx.domainRequest.deleteMany({ where });
          else await tx.organizationDomain.deleteMany({ where });
          return record(
            tx,
            actor,
            organizationId,
            row.domain,
            pending
              ? actor.role === "SUPER_ADMIN"
                ? "REJECTED"
                : "CANCELLED"
              : "REMOVED",
          );
        });
      },
    );
  }
}
