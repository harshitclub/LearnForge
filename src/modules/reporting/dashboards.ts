import {activeLicense} from "../courses/license.js";
import { withSuperAdminBypassTx, withTenantTx } from "../../infra/prisma.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";
import type { PageQuery } from "../../shared/pagination.js";

// Global totals must be independent of the organization directory cursor.
export function platformSummary() {
  return withSuperAdminBypassTx(async (tx) => {
    const organizations = await tx.organization.groupBy({
      by: ["status"],
      _count: true,
      _sum: { maxEmployees: true },
    });
    const employees = await tx.user.count({
      where: {
        role: "EMPLOYEE",
        status: { in: ["ACTIVE", "PENDING_VERIFICATION"] },
      },
    });
    const invitations = await tx.invitation.count({
      where: {
        role: "EMPLOYEE",
        status: "PENDING",
        expiresAt: { gt: new Date() },
      },
    });
    const counts = await tx.courseEnrollment.groupBy({
      by: ["status"],
      _count: true,
    });
    const courses = await tx.course.count({ where: { status: "ACTIVE" } });
    const issued = await tx.certificate.count({ where: { status: "ISSUED" } });
    return {
      organizations: organizations.reduce((sum, row) => sum + row._count, 0),
      activeOrganizations:
        organizations.find((row) => row.status === "ACTIVE")?._count ?? 0,
      capacity: organizations.reduce(
        (sum, row) => sum + (row._sum.maxEmployees ?? 0),
        0,
      ),
      occupied: employees + invitations,
      invitations,
      courses,
      issued,
      active: counts.find((row) => row.status === "ACTIVE")?._count ?? 0,
      completed: counts.find((row) => row.status === "COMPLETED")?._count ?? 0,
    };
  });
}

export function compareOrganizations(page: PageQuery) {
  return withSuperAdminBypassTx(async (tx) => {
    const rows = await tx.organization.findMany({
      where: { id: { gt: page.cursor } },
      orderBy: { id: "asc" },
      take: page.limit + 1,
      select: { id: true, name: true, status: true },
    });
    const visible = rows.slice(0, page.limit);
    const organizationId = { in: visible.map((row) => row.id) };
    const counts = await tx.courseEnrollment.groupBy({
      by: ["organizationId", "status"],
      where: { organizationId },
      _count: true,
    });
    const grades = await tx.assessmentAttempt.groupBy({
      by: ["organizationId", "passed"],
      where: { organizationId, status: "SUBMITTED" },
      _count: true,
    });
    const awards = await tx.certificate.groupBy({
      by: ["organizationId"],
      where: { organizationId, status: "ISSUED" },
      _count: true,
    });
    return {
      items: visible.map((org) => {
        const enrolled = counts.filter((x) => x.organizationId === org.id);
        const submitted = grades.filter((x) => x.organizationId === org.id);
        return {
          ...org,
          active: enrolled.find((x) => x.status === "ACTIVE")?._count ?? 0,
          completed:
            enrolled.find((x) => x.status === "COMPLETED")?._count ?? 0,
          submitted: submitted.reduce((sum, row) => sum + row._count, 0),
          passed: submitted.find((x) => x.passed)?._count ?? 0,
          issued: awards.find((x) => x.organizationId === org.id)?._count ?? 0,
        };
      }),
      nextCursor: rows.length > page.limit ? visible.at(-1)!.id : null,
    };
  });
}

export function learnerSummary(actor: AuthenticatedActor) {
  const { organizationId, userId } = actor;
  return withTenantTx(organizationId, async (tx) => {
    const counts = await tx.courseEnrollment.groupBy({
      by: ["status"],
      _count: true,
      where: {
        organizationId,
        userId,
        status: { in: ["ACTIVE", "COMPLETED"] },
        courseVersion: { course: { accesses: { some: activeLicense(organizationId) } } },
      },
    });
    const where = { organizationId, userId, status: "ISSUED" as const };
    const issued = await tx.certificate.count({ where });
    const recent = await tx.certificate.findMany({
      where,
      orderBy: [{ issuedAt: "desc" }, { id: "desc" }],
      take: 3,
      select: { snapshot: true, verificationCode: true, issuedAt: true },
    });
    return {
      active: counts.find((row) => row.status === "ACTIVE")?._count ?? 0,
      completed: counts.find((row) => row.status === "COMPLETED")?._count ?? 0,
      issued,
      recent: recent.map((c) => ({
        title: String(
          (c.snapshot as Record<string, unknown>)?.courseTitle ?? "",
        ),
        verificationCode: c.verificationCode,
        issuedAt: c.issuedAt,
      })),
    };
  });
}
