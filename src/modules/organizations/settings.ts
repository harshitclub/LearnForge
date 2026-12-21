import { NotFoundError } from "../../shared/errors/AppError.js";
import { brandOf, brandingFields } from "./branding.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { withTenantTx, getPrisma } from "../../infra/prisma.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { resolveTenantContext } from "../../shared/plugins/tenant.js";
import { orgIdParamsSchema } from "./organizations.schemas.js";
import { lockActiveOrg } from "./seatAllocator.js";

const fields = z.strictObject({
  displayName: z.string().trim().min(2).max(120).nullable(),
  logoInitials: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{1,2}$/)
    .toUpperCase()
    .nullable(),
  trainingAlerts: z.boolean(),
});
const view = {
  displayName: true,
  logoInitials: true,
  trainingAlerts: true,
} as const;

export async function settingsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const admins = [
    authenticateAuthoritative,
    requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
  ];
  const path = "/organizations/:id/settings";
  r.get(
    "/public/organizations/:slug/branding",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        params: z.strictObject({
          slug: z
            .string()
            .toLowerCase()
            .regex(/^[a-z0-9-]{2,64}$/),
        }),
        response: {
          200: z
            .object({ name: z.string(), logo: z.string().nullable() })
            .nullable(),
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const org = await getPrisma().organization.findFirst({
        where: { slug: req.params.slug, status: "ACTIVE" },
        select: brandingFields,
      });
      return org ? brandOf(org) : null;
    },
  );
  r.get(
    path,
    {
      preHandler: admins,
      schema: { params: orgIdParamsSchema, response: { 200: fields } },
    },
    async (req) => {
      const id = resolveTenantContext(req.actor!, req.params.id);
      const org = await withTenantTx(id, (tx) =>
        tx.organization.findUnique({ where: { id }, select: view }),
      );
      if (!org)
        throw new NotFoundError("ORG_NOT_FOUND", "Organization not found");
      return org;
    },
  );
  r.patch(
    path,
    {
      preHandler: admins,
      schema: {
        params: orgIdParamsSchema,
        body: fields.partial().refine((v) => Object.keys(v).length > 0),
        response: { 200: fields },
      },
    },
    async (req) => {
      const actor = req.actor!;
      const id = resolveTenantContext(actor, req.params.id);
      return withTenantTx(id, async (tx) => {
        await lockActiveOrg(tx, id);
        const org = await tx.organization.update({
          where: { id },
          data: req.body,
          select: view,
        });
        await tx.auditLog.create({
          data: {
            organizationId: id,
            actorId: actor.userId,
            action: "ORGANIZATION_SETTINGS_UPDATED",
            targetType: "Organization",
            targetId: id,
            metadata: { changes: Object.keys(req.body) },
          },
        });
        return org;
      });
    },
  );
}
