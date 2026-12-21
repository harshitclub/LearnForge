import { withSuperAdminBypassTx, withTenantTx, type TxClient } from "../../infra/prisma.js";
import { resolveTenantContext, type AuthenticatedActor } from "../../shared/plugins/tenant.js";
import { NotFoundError } from "../../shared/errors/AppError.js";
import { getOrgSeatStats } from "../organizations/seatAllocator.js";

export async function getOrganizationOverviewReport(
  actor: AuthenticatedActor,
  organizationIdInput?: string,
) {
  const targetOrgId = resolveTenantContext(actor, organizationIdInput);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN" ? withSuperAdminBypassTx(fn) : withTenantTx(targetOrgId, fn);

  return runInTx(async (tx) => {
    const where = { organizationId: targetOrgId };
    const org = await tx.organization.findUnique({
      where: { id: targetOrgId },
      select: { maxEmployees: true },
    });
    if (!org) throw new NotFoundError("ORG_NOT_FOUND", "Organization not found");
    const seats = await getOrgSeatStats(tx, targetOrgId, org.maxEmployees);
    const enrollments = await tx.courseEnrollment.groupBy({
      by: ["courseId", "status"],
      where,
      _count: true,
    });
    const attempts = await tx.assessmentAttempt.aggregate({
      where: { ...where, status: "SUBMITTED" },
      _avg: { scorePercent: true },
      _count: true,
    });
    const passedAttempts = await tx.assessmentAttempt.count({
      where: { ...where, status: "SUBMITTED", passed: true },
    });
    const certificates = await tx.certificate.groupBy({ by: ["status"], where, _count: true });
    const courses = await tx.course.findMany({
      where: { id: { in: enrollments.map((e) => e.courseId) } },
      select: { id: true, title: true },
    });
    const titles = new Map(courses.map((c) => [c.id, c.title]));
    const count = (status: string) =>
      enrollments.reduce((sum, e) => sum + (e.status === status ? e._count : 0), 0);
    const activeEnrollments = count("ACTIVE"),
      completedEnrollments = count("COMPLETED"),
      revokedEnrollments = count("REVOKED");
    const totalNonRevoked = activeEnrollments + completedEnrollments;
    const completionRatePercent =
      totalNonRevoked > 0 ? Math.round((completedEnrollments / totalNonRevoked) * 100) : 0;

    const passRatePercent = attempts._count
      ? Math.round((100 * passedAttempts) / attempts._count)
      : 0;
    const avgScorePercent = Math.round(attempts._avg.scorePercent ?? 0);
    const certCount = (status: string) =>
      certificates.find((c) => c.status === status)?._count ?? 0;
    const certCounts = {
      issued: certCount("ISSUED"),
      pendingOrGenerating: certCount("PENDING_GENERATION") + certCount("GENERATING"),
      failed: certCount("FAILED"),
      revoked: certCount("REVOKED"),
    };
    const courseMap = new Map<
      string,
      { courseId: string; courseTitle: string; enrolledCount: number; completedCount: number; revokedCount: number }
    >();
    for (const enr of enrollments) {
      const key = enr.courseId;
      const entry = courseMap.get(key) ?? {
        courseId: key,
        courseTitle: titles.get(key) ?? "",
        enrolledCount: 0,
        completedCount: 0,
        revokedCount: 0,
      };
      if (enr.status === "REVOKED") entry.revokedCount += enr._count;
      else entry.enrolledCount += enr._count;
      if (enr.status === "COMPLETED") entry.completedCount += enr._count;
      courseMap.set(key, entry);
    }

    return {
      organizationId: targetOrgId,
      seats,
      enrollments: {
        total: totalNonRevoked + revokedEnrollments,
        active: activeEnrollments,
        completed: completedEnrollments,
        revoked: revokedEnrollments,
        completionRatePercent,
      },
      assessments: {
        totalSubmitted: attempts._count,
        passed: passedAttempts,
        passRatePercent,
        avgScorePercent,
      },
      certificates: certCounts,
      courseBreakdown: [...courseMap.values()],
    };
  });
}

export async function listAuditLogs(
  actor: AuthenticatedActor,
  query: {
    organizationId?: string;
    action?: string;
    cursor?: string;
    limit: number;
  },
) {
  const targetOrgId = resolveTenantContext(actor, query.organizationId);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN" ? withSuperAdminBypassTx(fn) : withTenantTx(targetOrgId, fn);

  const rows = await runInTx((tx) =>
    tx.auditLog.findMany({
      where: {
        organizationId: targetOrgId,
        ...(query.action ? { action: query.action } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    }),
  );

  const hasMore = rows.length > query.limit;
  const items = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore ? items[items.length - 1]!.id : null;

  return {
    items: items.map((r) => ({
      id: r.id,
      organizationId: r.organizationId,
      actorId: r.actorId,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      metadata: r.metadata,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor,
  };
}
