import {teamRoutes} from "../teams/routes.js";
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
  bulkCsvUploadBodySchema,
  inviteResponseSchema,
  inviteUserBodySchema,
  updateUserStatusBodySchema,
  userIdParamsSchema,
} from "./users.schemas.js";
import {
  createBulkCsvImportJob,
  getUserDetails,
  listDirectory,
  manageInvitation,
  getBulkCsvImportJob,
  inviteUserInTx,
  updateUserProfile,
  updateUserStatus,
} from "./users.service.js";

export async function userRoutes(app: FastifyInstance): Promise<void> {
  teamRoutes(app);
  const r = app.withTypeProvider<ZodTypeProvider>();

  const admins = [
    authenticateAuthoritative,
    requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
  ];
  const orgQuery = z.strictObject({
    organizationId: z.string().uuid().optional(),
  });
  const byId = {
    preHandler: admins,
    schema: { params: userIdParamsSchema, querystring: orgQuery },
  };
  for (const kind of ["users", "invitations", "enrollments"] as const) {
    r.get(
      "/" + kind,
      {
        preHandler: admins,
        schema: {
          querystring: orgQuery.extend({
            overdue:z.literal("true").optional(),
            cursor: z.string().uuid().optional(),
            limit: z.coerce.number().int().min(1).max(100).default(20),
          }),
        },
      },
      async (req) => listDirectory(req.actor!, kind, req.query),
    );
  }
  r.get("/users/:id", byId, async (req) =>
    getUserDetails(req.actor!, req.params.id, req.query.organizationId),
  );
  r.patch(
    "/users/:id",
    {
      preHandler: admins,
      schema: {
        params: userIdParamsSchema,
        body: z.strictObject({
          organizationId: z.string().uuid(),
          fullName: z.string().trim().min(2).max(120),
          email: z.string().trim().email().max(254).optional(),
        }),
      },
    },
    async (req) => updateUserProfile(req.actor!, req.params.id, req.body),
  );
  r.post("/invitations/:id/resend", byId, async (req) =>
    manageInvitation(req.actor!, req.params.id, req.query.organizationId, true),
  );
  r.delete("/invitations/:id", byId, async (req) =>
    manageInvitation(
      req.actor!,
      req.params.id,
      req.query.organizationId,
      false,
    ),
  );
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
      const idempotencyKey = req.headers["idempotency-key"] as
        | string
        | undefined;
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

  r.post(
    "/users/bulk-csv",
    {
      preHandler: [
        authenticateAuthoritative,
        requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
      ],
      schema: {
        body: bulkCsvUploadBodySchema,
        response: {
          202: z.object({
            id: z.string().uuid(),
            organizationId: z.string().uuid(),
            status: z.enum([
              "PENDING",
              "PROCESSING",
              "COMPLETED",
              "COMPLETED_WITH_ERRORS",
              "FAILED",
            ]),
            r2ObjectKey: z.string(),
            createdAt: z.string(),
          }),
        },
      },
    },
    async (req, reply) => {
      const created = await createBulkCsvImportJob(req.actor!, req.body);
      return reply.status(202).send(created);
    },
  );

  r.get(
    "/users/bulk-csv/:jobId",
    {
      preHandler: [
        authenticateAuthoritative,
        requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
      ],
      schema: {
        params: z.strictObject({ jobId: z.string().uuid() }),
        querystring: orgQuery.extend({
          afterRow: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: {
          200: z.object({
            id: z.string().uuid(),
            organizationId: z.string().uuid(),
            status: z.enum([
              "PENDING",
              "PROCESSING",
              "COMPLETED",
              "COMPLETED_WITH_ERRORS",
              "FAILED",
            ]),
            totalRows: z.number(),
            processedRows: z.number(),
            failedRows: z.number(),
            createdAt: z.string(),
            nextRow: z.number().nullable(),
            rows: z.array(
              z.object({
                rowNumber: z.number(),
                email: z.string(),
                status: z.string(),
                error: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      return getBulkCsvImportJob(
        req.actor!,
        req.params.jobId,
        req.query.organizationId,
        req.query.afterRow,
        req.query.limit,
      );
    },
  );
}
