import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { runWithIdempotencyTx } from "../../shared/plugins/idempotency.js";
import { resolveTenantContext } from "../../shared/plugins/tenant.js";
import {
  inviteResponseSchema,
  inviteUserBodySchema,
  updateUserStatusBodySchema,
  userIdParamsSchema,
} from "./users.schemas.js";
import { inviteUserInTx, updateUserStatus } from "./users.service.js";

export async function userRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/users/invite",
    {
      preHandler: [
        authenticateAuthoritative,
        requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
      ],
      schema: {
        body: inviteUserBodySchema,
        response: { 201: inviteResponseSchema },
      },
    },
    async (req, reply) => {
      const idempotencyKey = req.headers["idempotency-key"] as string | undefined;
      const targetOrgId = resolveTenantContext(
        req.actor!,
        req.body.organizationId,
      );
      const result = await runWithIdempotencyTx({
        idempotencyKey,
        userId: req.actor!.userId,
        organizationId: targetOrgId,
        method: "POST",
        path: "/api/v1/users/invite",
        requestBody: req.body,
        statusCode: 201,
        bypassRls: req.actor!.role === "SUPER_ADMIN",
        fn: (tx) => inviteUserInTx(tx, req.actor!, req.body),
      });
      return reply.status(201).send(result.body);
    },
  );

  r.patch(
    "/users/:id/status",
    {
      preHandler: [
        authenticateAuthoritative,
        requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
      ],
      schema: {
        params: userIdParamsSchema,
        body: updateUserStatusBodySchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            organizationId: z.string().uuid(),
            status: z.enum(["PENDING_VERIFICATION", "ACTIVE", "DISABLED"]),
            role: z.enum(["SUPER_ADMIN", "CLIENT_ADMIN", "EMPLOYEE"]),
          }),
        },
      },
    },
    async (req) => {
      return updateUserStatus(req.actor!, req.params.id, req.body);
    },
  );
}
