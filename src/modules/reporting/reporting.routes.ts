import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { pageQuery } from "../../shared/pagination.js";
import { platformSummary, compareOrganizations, learnerSummary } from "./dashboards.js";
import { progressQuery, progressReport } from "./progressReport.js";
import { authenticateAuthoritative, requireRole } from "../../shared/plugins/auth.js";
import {
  auditLogsQuerySchema,
  overviewReportQuerySchema,
} from "./reporting.schemas.js";
import {
  getOrganizationOverviewReport,
  listAuditLogs,
} from "./reporting.service.js";

export async function reportingRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  const platform = [authenticateAuthoritative, requireRole("SUPER_ADMIN")];
  const admins = [authenticateAuthoritative, requireRole("SUPER_ADMIN", "CLIENT_ADMIN")];
  r.get("/reports/platform", { preHandler: platform }, async () => platformSummary());
  r.get("/reports/organizations", {
    preHandler: platform, schema: { querystring: pageQuery },
  }, async req => compareOrganizations(req.query));
  r.get("/learn/overview", {
    preHandler: [authenticateAuthoritative, requireRole("EMPLOYEE")],
  }, async req => learnerSummary(req.actor!));
  r.get("/reports/progress", {
    preHandler: admins, schema: { querystring: progressQuery },
  }, async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return progressReport(req.actor!, req.query);
  });

  r.get(
    "/reports/overview",
    {
      preHandler: admins,
      schema: {
        querystring: overviewReportQuerySchema,
        response: {
          200: z.object({
            organizationId: z.string().uuid(),
            seats: z.object({
              maxEmployees: z.number(),
              activeEmployees: z.number(),
              pendingInvitations: z.number(),
              consumedSeats: z.number(),
              remainingSeats: z.number(),
            }),
            enrollments: z.object({
              total: z.number(),
              active: z.number(),
              completed: z.number(),
              revoked: z.number(),
              completionRatePercent: z.number(),
            }),
            assessments: z.object({
              totalSubmitted: z.number(),
              passed: z.number(),
              passRatePercent: z.number(),
              avgScorePercent: z.number(),
            }),
            certificates: z.object({
              issued: z.number(),
              pendingOrGenerating: z.number(),
              failed: z.number(),
              revoked: z.number(),
            }),
            courseBreakdown: z.array(
              z.object({
                courseId: z.string().uuid(),
                courseTitle: z.string(),
                enrolledCount: z.number(),
                completedCount: z.number(),
                revokedCount: z.number(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      return getOrganizationOverviewReport(req.actor!, req.query.organizationId);
    },
  );

  r.get(
    "/reports/audit-logs",
    {
      preHandler: admins,
      schema: {
        querystring: auditLogsQuerySchema,
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string().uuid(),
                organizationId: z.string().uuid().nullable(),
                actorId: z.string().uuid(),
                action: z.string(),
                targetType: z.string(),
                targetId: z.string(),
                metadata: z.unknown(),
                createdAt: z.string(),
              }),
            ),
            nextCursor: z.string().uuid().nullable(),
          }),
        },
      },
    },
    async (req) => {
      return listAuditLogs(req.actor!, req.query);
    },
  );
}
