import { announceAssignments } from "../modules/notifications/reminders.js";
import type {
  PrismaClient,
  AssignmentOutcome,
} from "../generated/prisma/client.js";

// Claim a bounded chunk. A crashed transaction leaves all pending rows retryable.
export async function processAssignments(db: PrismaClient) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls','true',true)`;
    const [claim] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "AssignmentBatch" WHERE finished_at IS NULL ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!claim) return;
    const batch = await tx.assignmentBatch.findUniqueOrThrow({
      where: claim,
      include: { courseVersion: true },
    });
    const {
      organizationId,
      actorId,
      courseVersionId,
      mandatory,
      dueAt,
      id: batchId,
    } = batch;
    const { courseId } = batch.courseVersion;
    const pending = { organizationId, batchId, outcome: "PENDING" as const };
    const rows = await tx.assignmentResult.findMany({
      where: pending,
      orderBy: { userId: "asc" },
      take: 100,
      select: { userId: true },
    });
    const users = rows.map((r) => r.userId);
    const [actor] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT u.id FROM "User" u JOIN "Organization" o ON o.id=u.organization_id JOIN "Organization" t ON t.id=${organizationId}::uuid
 WHERE u.id=${actorId}::uuid AND u.status='ACTIVE' AND o.status='ACTIVE' AND t.status='ACTIVE'
 AND (u.role='SUPER_ADMIN' OR (u.role='CLIENT_ADMIN' AND u.organization_id=t.id)) FOR SHARE`;
    const licenses = await tx.$queryRaw<
      { id: string }[]
    >`SELECT a.id FROM "OrganizationCourseAccess" a JOIN "Course" c ON c.id=a.course_id AND c.status<>'ARCHIVED' WHERE (a.expires_at IS NULL OR a.expires_at>now()) AND a.organization_id=${organizationId}::uuid AND course_id=${courseId}::uuid FOR SHARE`;
    if (
      !actor ||
      !licenses.length ||
      batch.courseVersion.status !== "PUBLISHED"
    ) {
      await tx.assignmentResult.updateMany({
        where: pending,
        data: { outcome: "UNAVAILABLE" },
      });
    } else {
      const active = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "User" WHERE organization_id=${organizationId}::uuid AND id=ANY(${users}::uuid[]) AND role='EMPLOYEE' AND status='ACTIVE' ORDER BY id FOR SHARE`;
      const inserted = await tx.courseEnrollment.createManyAndReturn({
        data: active.map(({ id: userId }) => ({
          organizationId,
          userId,
          courseId,
          courseVersionId,
          batchId,
          mandatory,
          dueAt,
        })),
        skipDuplicates: true,
      });
      await announceAssignments(tx, inserted);
      const created = new Set(inserted.map((row) => row.userId));
      const enrollments = await tx.courseEnrollment.findMany({
        where: {
          organizationId,
          userId: { in: active.map((u) => u.id) },
          courseId,
        },
        select: { userId: true, status: true },
      });
      const statuses = new Map(enrollments.map((e) => [e.userId, e.status]));
      const groups = new Map<AssignmentOutcome, string[]>();
      for (const id of users) {
        const status = statuses.get(id);
        const outcome = created.has(id)
          ? "ASSIGNED"
          : !status
            ? "INACTIVE"
            : status === "ACTIVE"
              ? "ALREADY_ASSIGNED"
              : status;
        const ids = groups.get(outcome) ?? [];
        ids.push(id);
        groups.set(outcome, ids);
      }
      for (const [outcome, ids] of groups)
        await tx.assignmentResult.updateMany({
          where: { ...pending, userId: { in: ids } },
          data: { outcome },
        });
    }
    if (!(await tx.assignmentResult.findFirst({ where: pending }))) {
      await tx.assignmentBatch.update({
        where: claim,
        data: { finishedAt: new Date() },
      });
      await tx.auditLog.create({
        data: {
          organizationId,
          actorId,
          action: "ASSIGNMENT_BATCH_FINISHED",
          targetType: "AssignmentBatch",
          targetId: batchId,
        },
      });
    }
  });
}
