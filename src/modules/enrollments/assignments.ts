import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { withTenantTx, type TxClient } from "../../infra/prisma.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { resolveTenantContext } from "../../shared/plugins/tenant.js";
import { runWithIdempotencyTx } from "../../shared/plugins/idempotency.js";
import { pageQuery } from "../../shared/pagination.js";
import {
  ValidationError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import { lockActiveOrg } from "../organizations/seatAllocator.js";
import { requireLicense } from "./enrollments.service.js";

const uuid = z.string().uuid().toLowerCase();
const ids = z
  .array(uuid)
  .max(500)
  .default([])
  .transform((v) => [...new Set(v)]);
const policy = z.strictObject({
  mandatory: z.boolean(),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
});
const request = policy.extend({
  organizationId: uuid,
  courseId: uuid,
  userIds: ids,
  teamIds: ids,
  departmentIds: ids,
});
const preHandler = [
  authenticateAuthoritative,
  requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
];
const batches = "/enrollments/batches";
const orgQuery = pageQuery.extend({ organizationId: uuid });
function deadline(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now())
    throw new ValidationError("Choose a future deadline.");
  return date;
}

async function submit(
  tx: TxClient,
  actorId: string,
  body: z.infer<typeof request>,
) {
  const {
    organizationId,
    courseId,
    departmentIds,
    teamIds,
    userIds,
    mandatory,
  } = body;
  const dueAt = deadline(body.dueAt);
  await lockActiveOrg(tx, organizationId);
  await requireLicense(tx, organizationId, courseId);
  const version = await tx.courseVersion.findFirst({
    where: { courseId, status: "PUBLISHED",course:{status:{not:"ARCHIVED"}} },
    orderBy: { versionNumber: "desc" },
    select: { id: true },
  });
  if (!version) throw new ValidationError("Choose a published course.");
  if (
    (await tx.department.count({
      where: { organizationId, id: { in: departmentIds } },
    })) !== departmentIds.length ||
    (await tx.team.count({
      where: { organizationId, id: { in: teamIds } },
    })) !== teamIds.length ||
    (await tx.user.count({
      where: { organizationId, id: { in: userIds }, role: "EMPLOYEE" },
    })) !== userIds.length
  )
    throw new ValidationError(
      "Select employees and groups from this organization.",
    );
  const { id } = await tx.assignmentBatch.create({
    data: {
      organizationId,
      actorId,
      courseVersionId: version.id,
      departmentIds,
      teamIds,
      mandatory,
      dueAt,
    },
  });
  // Snapshot recipients in one statement. Overlapping groups cannot duplicate a user.
  const total = await tx.$executeRaw`
 INSERT INTO "AssignmentResult" (organization_id,batch_id,user_id)
 SELECT u.organization_id,${id}::uuid,u.id FROM "User" u
 WHERE u.organization_id=${organizationId}::uuid AND u.role='EMPLOYEE'
 AND (u.id=ANY(${userIds}::uuid[]) OR u.department_id=ANY(${departmentIds}::uuid[])
 OR EXISTS (SELECT 1 FROM "TeamMembership" m WHERE m.organization_id=u.organization_id AND m.user_id=u.id AND m.team_id=ANY(${teamIds}::uuid[])))`;
  if (!total) throw new ValidationError("No employees match this selection.");
  await tx.auditLog.create({
    data: {
      organizationId,
      actorId,
      action: "ASSIGNMENT_BATCH_CREATED",
      targetType: "AssignmentBatch",
      targetId: id,
      metadata: { courseId, total, mandatory, dueAt: body.dueAt },
    },
  });
  return { id, total };
}

export function assignmentRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.post(
    batches,
    {
      preHandler,
      schema: {
        body: request,
        headers: z.looseObject({
          "idempotency-key": z.string().trim().min(1).max(128),
        }),
      },
    },
    async (req, reply) => {
      const actor = req.actor!,
        organizationId = resolveTenantContext(actor, req.body.organizationId);
      const result = await runWithIdempotencyTx({
        idempotencyKey: req.headers["idempotency-key"],
        userId: actor.userId,
        organizationId,
        method: "POST",
        path: batches,
        requestBody: req.body,
        statusCode: 202,
        fn: (tx) => submit(tx, actor.userId, req.body),
      });
      return reply.code(202).send(result.body);
    },
  );
  r.get(
    batches,
    { preHandler, schema: { querystring: orgQuery } },
    async (req) => {
      const organizationId = resolveTenantContext(
        req.actor!,
        req.query.organizationId,
      );
      const { limit, cursor } = req.query;
      return withTenantTx(organizationId, async (tx) => {
        const rows = await tx.assignmentBatch.findMany({
          where: { organizationId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          ...(cursor
            ? {
                cursor: { organizationId_id: { organizationId, id: cursor } },
                skip: 1,
              }
            : {}),
          take: limit + 1,
          select: {
            id: true,
            createdAt: true,
            finishedAt: true,
            mandatory: true,
            dueAt: true,
            _count: { select: { results: true } },
            courseVersion: {
              select: {
                versionNumber: true,
                course: { select: { title: true } },
              },
            },
          },
        });
        return {
          items: rows.slice(0, limit),
          nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
        };
      });
    },
  );
  r.get(
    batches + "/:id",
    {
      preHandler,
      schema: { params: z.strictObject({ id: uuid }), querystring: orgQuery },
    },
    async (req) => {
      const organizationId = resolveTenantContext(
        req.actor!,
        req.query.organizationId,
      );
      const where = { organizationId, batchId: req.params.id };
      const { limit, cursor } = req.query;
      return withTenantTx(organizationId, async (tx) => {
        const batch = await tx.assignmentBatch.findFirst({
          where: { organizationId, id: where.batchId },
          select: { finishedAt: true },
        });
        if (!batch)
          throw new NotFoundError(
            "BATCH_NOT_FOUND",
            "Assignment batch not found.",
          );
        const counts = await tx.assignmentResult.groupBy({
          by: ["outcome"],
          where,
          _count: true,
        });
        const rows = await tx.assignmentResult.findMany({
          where: { ...where, userId: { gt: cursor } },
          take: limit + 1,
          orderBy: { userId: "asc" },
          select: {
            userId: true,
            outcome: true,
            user: { select: { fullName: true, email: true } },
          },
        });
        return {
          ...batch,
          counts: Object.fromEntries(counts.map((c) => [c.outcome, c._count])),
          items: rows.slice(0, limit),
          nextCursor: rows.length > limit ? rows[limit - 1]!.userId : null,
        };
      });
    },
  );
  r.patch(
    "/enrollments/:id/policy",
    {
      preHandler,
      schema: {
        params: z.strictObject({ id: uuid }),
        body: policy.extend({ organizationId: uuid }),
      },
    },
    async (req) => {
      const organizationId = resolveTenantContext(
          req.actor!,
          req.body.organizationId,
        ),
        id = req.params.id;
      return withTenantTx(organizationId, async (tx) => {
        await lockActiveOrg(tx, organizationId);
        const current = await tx.courseEnrollment.findFirst({
          where: { organizationId, id, status: "ACTIVE" },
        });
        if (!current)
          throw new NotFoundError(
            "ENROLLMENT_NOT_ACTIVE",
            "Active enrollment not found.",
          );
        const { mandatory, dueAt } = req.body;
        const data = {
          mandatory,
          dueAt:
            dueAt === current.dueAt?.toISOString()
              ? current.dueAt
              : deadline(dueAt),
        };
        const saved = await tx.courseEnrollment.updateMany({
          where: { id, organizationId, status: "ACTIVE" },
          data,
        });
        if (!saved.count)
          throw new ValidationError("Enrollment is no longer active.");
        await tx.auditLog.create({
          data: {
            organizationId,
            actorId: req.actor!.userId,
            action: "ASSIGNMENT_POLICY_UPDATED",
            targetType: "CourseEnrollment",
            targetId: id,
            metadata: { mandatory, dueAt },
          },
        });
        return { id };
      });
    },
  );
}
