import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";
import { lockOrgAndCheckSeats } from "../organizations/seatAllocator.js";

export async function getOrganizationOverviewReport(
  actor: AuthenticatedActor,
  organizationIdInput?: string,
) {
  const targetOrgId = resolveTenantContext(actor, organizationIdInput);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

  return runInTx(async (tx) => {
    const seats = await lockOrgAndCheckSeats(tx, targetOrgId, 0);

    const [enrollments, attempts, certificates] = await Promise.all([
      tx.courseEnrollment.findMany({
        where: { organizationId: targetOrgId },
        include: {
          courseVersion: {
            include: { course: { select: { id: true, title: true } } },
          },
        },
      }),
      tx.assessmentAttempt.findMany({
        where: { organizationId: targetOrgId, status: "SUBMITTED" },
        select: { scorePercent: true, passed: true, assessmentVersionId: true },
      }),
      tx.certificate.findMany({
        where: { organizationId: targetOrgId },
        select: { status: true },
      }),
    ]);

    const activeEnrollments = enrollments.filter((e) => e.status === "ACTIVE").length;
    const completedEnrollments = enrollments.filter((e) => e.status === "COMPLETED").length;
    const revokedEnrollments = enrollments.filter((e) => e.status === "REVOKED").length;
    const totalNonRevoked = activeEnrollments + completedEnrollments;
    const completionRatePercent =
      totalNonRevoked > 0 ? Math.round((completedEnrollments / totalNonRevoked) * 100) : 0;

    const passedAttempts = attempts.filter((a) => a.passed === true).length;
    const passRatePercent =
      attempts.length > 0 ? Math.round((passedAttempts / attempts.length) * 100) : 0;
    const avgScorePercent =
      attempts.length > 0
        ? Math.round(
            attempts.reduce((sum, a) => sum + (a.scorePercent ?? 0), 0) /
              attempts.length,
          )
        : 0;

    const certCounts = {
      issued: certificates.filter((c) => c.status === "ISSUED").length,
      pendingOrGenerating: certificates.filter(
        (c) => c.status === "PENDING_GENERATION" || c.status === "GENERATING",
      ).length,
      failed: certificates.filter((c) => c.status === "FAILED").length,
      revoked: certificates.filter((c) => c.status === "REVOKED").length,
    };

    const courseMap = new Map<
      string,
      { courseId: string; courseTitle: string; enrolledCount: number; completedCount: number }
    >();
    for (const enr of enrollments) {
      if (enr.status === "REVOKED") continue;
      const key = enr.courseVersion.course.id;
      const entry = courseMap.get(key) ?? {
        courseId: key,
        courseTitle: enr.courseVersion.course.title,
        enrolledCount: 0,
        completedCount: 0,
      };
      entry.enrolledCount++;
      if (enr.status === "COMPLETED") entry.completedCount++;
      courseMap.set(key, entry);
    }

    return {
      organizationId: targetOrgId,
      seats,
      enrollments: {
        total: enrollments.length,
        active: activeEnrollments,
        completed: completedEnrollments,
        revoked: revokedEnrollments,
        completionRatePercent,
      },
      assessments: {
        totalSubmitted: attempts.length,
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
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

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
