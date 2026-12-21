import { domainRoutes } from "./domains.js";
import { settingsRoutes } from "./settings.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  authenticate,
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { runWithIdempotencyTx } from "../../shared/plugins/idempotency.js";
import {
  createOrgBodySchema,
  listOrgsQuerySchema,
  orgIdParamsSchema,
  orgResponseSchema,
  updateOrgBodySchema,
} from "./organizations.schemas.js";
import {
  createOrganizationInTx,
  getOrganization,
  listOrganizations,
  updateOrganization,
} from "./organizations.service.js";

export async function organizationRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  await settingsRoutes(app);
  await domainRoutes(app);

  r.post(
    "/organizations",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        body: createOrgBodySchema,
        response: { 201: orgResponseSchema },
      },
    },
    async (req, reply) => {
      const idempotencyKey = req.headers["idempotency-key"] as string | undefined;
      const result = await runWithIdempotencyTx({
        idempotencyKey,
        userId: req.actor!.userId,
        organizationId: req.actor!.organizationId,
        method: "POST",
        path: "/api/v1/organizations",
        requestBody: req.body,
        statusCode: 201,
        bypassRls: true,
        fn: (tx) => createOrganizationInTx(tx, req.actor!, req.body),
      });
      return reply.status(201).send(result.body);
    },
  );

  r.get(
    "/organizations",
    {
      preHandler: [authenticate, requireRole("SUPER_ADMIN")],
      schema: {
        querystring: listOrgsQuerySchema,
        response: {
          200: z.object({
            data: z.array(orgResponseSchema),
            nextCursor: z.string().uuid().nullable(),
          }),
        },
      },
    },
    async (req) => {
      return listOrganizations(req.query);
    },
  );

  r.get(
    "/organizations/me",
    {
      preHandler: [authenticate, requireRole("CLIENT_ADMIN", "SUPER_ADMIN")],
      schema: {
        response: { 200: orgResponseSchema },
      },
    },
    async (req) => {
      return getOrganization(req.actor!);
    },
  );

  r.get(
    "/organizations/:id",
    {
      preHandler: [authenticate, requireRole("SUPER_ADMIN")],
      schema: {
        params: orgIdParamsSchema,
        response: { 200: orgResponseSchema },
      },
    },
    async (req) => {
      return getOrganization(req.actor!, req.params.id);
    },
  );

  r.patch(
    "/organizations/:id",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: orgIdParamsSchema,
        body: updateOrgBodySchema,
        response: { 200: orgResponseSchema },
      },
    },
    async (req) => {
      return updateOrganization(req.actor!, req.params.id, req.body);
    },
  );
}
