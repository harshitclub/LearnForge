import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { withSuperAdminBypassTx as platform } from "../../infra/prisma.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import { countConsumedEmployeeSeats } from "../organizations/seatAllocator.js";
import { query, superOnly, params, windowOf, page } from "./governance.js";
import { pageQuery } from "../../shared/pagination.js";
const date = z.iso.datetime({ offset: true }).nullable();
export function planRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>(),
    preHandler = superOnly;
  r.get(
    "/platform/plans",
    { preHandler, schema: { querystring: query } },
    (req) =>
      platform(async (tx) => {
        const { q, limit, organizationId } = req.query;
        const items = await tx.organization.findMany({
          ...windowOf(req.query),
          where: {
            id: organizationId,
            name: { contains: q, mode: "insensitive" },
          },
          select: {
            id: true,
            name: true,
            status: true,
            maxEmployees: true,
            planChanges: {
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { id: true, name: true, renewAt: true },
            },
          },
        });
        return page(items, limit);
      }),
  );
  r.get(
    "/platform/plans/:id/history",
    { preHandler, schema: { params, querystring: pageQuery } },
    (req) =>
      platform(async (tx) =>
        page(
          await tx.planChange.findMany({
            ...windowOf(req.query),
            where: { organizationId: req.params.id },
          }),
          req.query.limit,
        ),
      ),
  );
  r.post(
    "/platform/plans/:id",
    {
      preHandler,
      schema: {
        params,
        body: z.strictObject({
          name: z.string().trim().min(1).max(90),
          seats: z.number().int().min(0).max(1000000),
          renewAt: date,
          previousId: z.uuid().nullable(),
        }),
      },
    },
    (req) =>
      platform(async (tx) => {
        const organizationId = req.params.id,
          actorId = req.actor!.userId,
          { name, seats, previousId } = req.body,
          renewAt = req.body.renewAt ? new Date(req.body.renewAt) : null;
        const [org] = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "Organization" WHERE id=${organizationId}::uuid FOR UPDATE`;
        if (!org) throw new NotFoundError();
        const current = await tx.planChange.findFirst({
          where: { organizationId },
          orderBy: { createdAt: "desc" },
        });
        if ((current?.id ?? null) !== previousId)
          throw new ConflictError(
            "PLAN_CHANGED",
            "Plan changed. Refresh before saving.",
          );
        const stats = await countConsumedEmployeeSeats(tx, organizationId);
        if (stats.consumedSeats > seats)
          throw new ConflictError(
            "SEATS_IN_USE",
            "At least " + stats.consumedSeats + " employee seats are occupied.",
          );
        await tx.organization.update({
          where: { id: organizationId },
          data: { maxEmployees: seats },
        });
        const plan = await tx.planChange.create({
          data: { organizationId, name, seats, actorId, renewAt },
        });
        await tx.auditLog.create({
          data: {
            actorId,
            organizationId,
            action: "PLAN_UPDATED",
            targetId: plan.id,
            targetType: "PlanChange",
          },
        });
        return { id: plan.id };
      }),
  );
  r.get(
    "/platform/licenses",
    {
      preHandler,
      schema: {
        querystring: query.extend({
          state: z.enum(["expired", "soon", "unlimited"]).optional(),
        }),
      },
    },
    (req) =>
      platform(async (tx) => {
        const { organizationId, q, limit, cursor, state } = req.query,
          now = new Date(),
          match = { contains: q, mode: "insensitive" as const };
        const expiresAt =
          state === "expired"
            ? { lte: now }
            : state === "soon"
              ? { gt: now, lte: new Date(Date.now() + 30 * 86400000) }
              : state === "unlimited"
                ? null
                : undefined;
        const rows = await tx.organizationCourseAccess.findMany({
          where: {
            organizationId,
            expiresAt,
            OR: [
              { organization: { name: match } },
              { course: { title: match } },
            ],
          },
          take: limit + 1,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            expiresAt: true,
            grantedAt: true,
            organization: { select: { name: true } },
            course: { select: { title: true } },
          },
        });
        return page(rows, limit);
      }),
  );
  r.patch(
    "/platform/licenses/:id",
    {
      preHandler,
      schema: {
        params,
        body: z.strictObject({ expiresAt: date, previous: date }),
      },
    },
    (req) =>
      platform(async (tx) => {
        const expiresAt = req.body.expiresAt
          ? new Date(req.body.expiresAt)
          : null;
        if (expiresAt && expiresAt <= new Date())
          throw new ValidationError(
            "Choose a future expiry or clear it for unlimited access.",
          );
        const [row] = await tx.organizationCourseAccess.updateManyAndReturn({
          where: {
            id: req.params.id,
            expiresAt: req.body.previous ? new Date(req.body.previous) : null,
          },
          data: { expiresAt },
        });
        if (!row)
          throw new ConflictError(
            "CHANGED",
            "License changed or revoked. Refresh before saving.",
          );
        await tx.auditLog.create({
          data: {
            organizationId: row.organizationId,
            actorId: req.actor!.userId,
            action: "LICENSE_TERM_CHANGED",
            targetType: "OrganizationCourseAccess",
            targetId: row.id,
            metadata: {
              courseId: row.courseId,
              previous: req.body.previous,
              expiresAt: req.body.expiresAt,
            },
          },
        });
        return { id: row.id };
      }),
  );
}
