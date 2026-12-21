import {activeLicense} from "../courses/license.js";
import { announceAssignments } from "../notifications/reminders.js";
import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import { getRedisCache } from "../../infra/redisCache.js";
import { buildProgressHashKey } from "../progress/luaScripts.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";

export async function requireLicense(
  tx: TxClient,
  org: string,
  course: string,
) {
  const rows = await tx.$queryRaw<
    Array<{ id: string; expiresAt:Date|null }>
  >`SELECT id, expires_at AS "expiresAt" FROM "OrganizationCourseAccess" WHERE organization_id=${org}::uuid AND course_id=${course}::uuid AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`;
  if (!rows.length)
    throw new ForbiddenError(
      "COURSE_NOT_LICENSED",
      "Organization is not licensed for this course",
    );
  return rows[0]!.expiresAt;
}

export function enrollmentOptions(
  actor: AuthenticatedActor,
  query: {
    organizationId?: string;
    kind: "employee" | "course";
    cursor?: string;
    limit: number;
    search?: string;
    id?: string;
  },
) {
  const organizationId = resolveTenantContext(actor, query.organizationId);
  return withTenantTx(organizationId, async (tx) => {
    const match = {
      contains: query.search ?? "",
      mode: "insensitive" as const,
    };
    const page = { take: query.limit + 1, orderBy: { id: "asc" as const } };
    const id = { gt: query.cursor, equals: query.id };
    const items =
      query.kind === "employee"
        ? (
            await tx.user.findMany({
              ...page,
              where: {
                id,
                organizationId,
                role: "EMPLOYEE",
                status: "ACTIVE",
                OR: [{ fullName: match }, { email: match }],
              },
              select: { id: true, fullName: true, email: true },
            })
          ).map((u) => ({ id: u.id, label: u.fullName + " (" + u.email + ")" }))
        : (
            await tx.course.findMany({
              ...page,
              where: {
                id,
                title: match,
                status: { not: "ARCHIVED" },
                accesses: { some: activeLicense(organizationId) },
                versions: { some: { status: "PUBLISHED" } },
              },
              select: {
                id: true,
                title: true,
                versions: {
                  where: { status: "PUBLISHED" },
                  orderBy: { versionNumber: "desc" },
                  take: 1,
                  select: { versionNumber: true },
                },
              },
            })
          ).map((c) => ({
            id: c.id,
            label: c.title + " · v" + c.versions[0]!.versionNumber,
          }));
    return {
      items: items.slice(0, query.limit),
      nextCursor:
        items.length > query.limit ? items[query.limit - 1]!.id : null,
    };
  });
}

export async function enrollUserInCourse(
  actor: AuthenticatedActor,
  input: {
    reactivate?: boolean;
    userId: string;
    courseId: string;
    organizationId?: string;
  },
) {
  const targetOrgId = resolveTenantContext(actor, input.organizationId);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

  return runInTx((tx) => enrollInTx(tx, actor, input, targetOrgId));
}

export async function enrollInTx(
  tx: TxClient,
  actor: AuthenticatedActor,
  input: {
    userId: string;
    courseId: string;
    reactivate?: boolean;
    dueAt?: Date | null;
  },
  targetOrgId: string,
) {
  await requireLicense(tx, targetOrgId, input.courseId);
  const [targetUser, publishedVersion] = await Promise.all([
    tx.user.findFirst({
      where: {
        id: input.userId,
        organizationId: targetOrgId,
        role: "EMPLOYEE",
      },
      select: { id: true, status: true },
    }),
    tx.courseVersion.findFirst({
      where: {
        courseId: input.courseId,
        status: "PUBLISHED",
        course: { status: { not: "ARCHIVED" } },
      },
      orderBy: { versionNumber: "desc" },
      select: { id: true },
    }),
  ]);

  if (!targetUser || targetUser.status !== "ACTIVE") {
    throw new NotFoundError(
      "ACTIVE_USER_NOT_FOUND",
      "Active user not found in organization",
    );
  }
  if (!publishedVersion) {
    throw new ConflictError(
      "COURSE_NOT_PUBLISHED",
      "Course has no published version available for enrollment",
    );
  }

  const existing = await tx.courseEnrollment.findUnique({
    where: {
      userId_courseId: { userId: input.userId, courseId: input.courseId },
    },
  });
  if (existing) {
    if (existing.status !== "REVOKED")
      return { ...existing, assignedAt: existing.assignedAt.toISOString() };
    if (!input.reactivate)
      throw new ConflictError(
        "REACTIVATION_REQUIRED",
        "Send reactivate=true to restore this enrollment",
      );
  }
  const completed =
    existing &&
    (await tx.certificate.findUnique({
      where: {
        userId_courseVersionId: {
          userId: input.userId,
          courseVersionId: existing.courseVersionId,
        },
      },
      select: { id: true },
    }));
  const enrollment = await tx.courseEnrollment.upsert({
    where: {
      userId_courseId: { userId: input.userId, courseId: input.courseId },
    },
    create: {
      organizationId: targetOrgId,
      userId: input.userId,
      courseId: input.courseId,
      courseVersionId: publishedVersion.id,
      dueAt: input.dueAt,
      status: "ACTIVE",
    },
    update: existing
      ? { status: completed ? "COMPLETED" : "ACTIVE", assignedAt: new Date() }
      : {},
  });

  if (enrollment.status === "ACTIVE")
    await announceAssignments(tx, [enrollment]);
  await tx.auditLog.create({
    data: {
      organizationId: targetOrgId,
      actorId: actor.userId,
      action: "COURSE_ENROLLED",
      targetType: "CourseEnrollment",
      targetId: enrollment.id,
      metadata: {
        userId: input.userId,
        courseId: input.courseId,
        courseVersionId: enrollment.courseVersionId,
      },
    },
  });

  return {
    id: enrollment.id,
    organizationId: enrollment.organizationId,
    userId: enrollment.userId,
    courseId: enrollment.courseId,
    courseVersionId: enrollment.courseVersionId,
    status: enrollment.status,
    assignedAt: enrollment.assignedAt.toISOString(),
  };
}

export async function revokeEnrollment(
  actor: AuthenticatedActor,
  enrollmentId: string,
  organizationIdInput?: string,
) {
  const targetOrgId = resolveTenantContext(actor, organizationIdInput);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

  return runInTx(async (tx) => {
    const existing = await tx.courseEnrollment.findFirst({
      where: { id: enrollmentId, organizationId: targetOrgId },
    });
    if (!existing) {
      throw new NotFoundError("ENROLLMENT_NOT_FOUND", "Enrollment not found");
    }

    const updated = await tx.courseEnrollment.update({
      where: { id: existing.id },
      data: { status: "REVOKED" },
    });

    await tx.auditLog.create({
      data: {
        organizationId: targetOrgId,
        actorId: actor.userId,
        action: "COURSE_ENROLLMENT_REVOKED",
        targetType: "CourseEnrollment",
        targetId: updated.id,
      },
    });

    return { id: updated.id, status: updated.status };
  });
}

export async function listMyCourses(
  actor: AuthenticatedActor,
  courseId?: string,
  page: import("../../shared/pagination.js").PageQuery & {
    overdue?: string;
  } = { limit: 50 },
) {
  return withTenantTx(actor.organizationId, async (tx) => {
    const now = new Date();
    const enrollments = await tx.courseEnrollment.findMany({
      take: page.limit,
      orderBy: { id: "asc" },
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        id: { gt: page.cursor },
        courseId,
        ...(page.overdue
          ? { status: "ACTIVE" as const, dueAt: { lt: now } }
          : { status: { in: ["ACTIVE" as const, "COMPLETED" as const] } }),
        courseVersion: {
          course: {
            accesses: { some: activeLicense(actor.organizationId) },
          },
        },
      },
      include: {
        courseVersion: {
          include: {
            course: { select: { title: true, description: true } },
            assessmentVer: { select: { status: true } },
            videos: {
              orderBy: { orderIndex: "asc" },
              include: {
                video: {
                  select: { id: true, title: true, durationSeconds: true },
                },
              },
            },
          },
        },
      },
    });

    if (courseId && !enrollments.length)
      throw new NotFoundError("COURSE_NOT_FOUND", "Course unavailable");
    const progressRows = await tx.videoProgress.findMany({
      select: {
        courseVersionId: true,
        videoId: true,
        isCompleted: true,
        revision: true,
        sessionGeneration: true,
        lastPositionSecs: true,
        uniqueWatchedSecs: true,
      },
      where: {
        courseVersionId: { in: enrollments.map((e) => e.courseVersionId) },
        organizationId: actor.organizationId,
        userId: actor.userId,
      },
    });

    // Show recent positions before the worker flushes them. Only durable completion unlocks lessons.
    if (progressRows.length) {
      const cache = getRedisCache();
      if (cache.status === "ready") {
        const batch = cache.pipeline();
        for (const row of progressRows) {
          const key = buildProgressHashKey({
            userId: actor.userId,
            organizationId: actor.organizationId,
            videoId: row.videoId,
            courseVersionId: row.courseVersionId,
          });
          batch.hmget(
            key,
            "revision",
            "sessionGeneration",
            "lastPositionSecs",
            "uniqueWatchedSecs",
          );
        }
        const results = await batch.exec().catch(() => null);
        progressRows.forEach((row, index) => {
          const values = results?.[index]?.[1];
          if (!Array.isArray(values)) return;
          if (
            values.length !== 4 ||
            values.some((v) => v == null || !Number.isFinite(Number(v)))
          )
            return;
          const [revision, generation, position, watched] = values.map(
            Number,
          ) as [number, number, number, number];
          if (generation === row.sessionGeneration && revision > row.revision) {
            row.lastPositionSecs = position;
            row.uniqueWatchedSecs = Math.max(row.uniqueWatchedSecs, watched);
          }
        });
      }
    }
    const progressMap = new Map(
      progressRows.map((p) => [`${p.courseVersionId}:${p.videoId}`, p]),
    );

    return enrollments.map((enr) => {
      let allPreviousRequiredCompleted = true;
      const videos = enr.courseVersion.videos.map((link) => {
        const prog = progressMap.get(`${enr.courseVersionId}:${link.videoId}`);
        const isCompleted = prog?.isCompleted ?? false;
        const isLocked = !allPreviousRequiredCompleted;
        if (link.isRequired && !isCompleted) {
          allPreviousRequiredCompleted = false;
        }
        return {
          moduleName: link.moduleName,
          videoId: link.video.id,
          title: link.video.title,
          orderIndex: link.orderIndex,
          durationSeconds: link.video.durationSeconds,
          isRequired: link.isRequired,
          isCompleted,
          isLocked,
          uniqueWatchedSecs: prog?.uniqueWatchedSecs ?? 0,
          lastPositionSecs: prog?.lastPositionSecs ?? 0,
        };
      });

      return {
        mandatory: enr.mandatory,
        dueAt: enr.dueAt?.toISOString() ?? null,
        overdue: enr.status === "ACTIVE" && !!enr.dueAt && enr.dueAt < now,
        enrollmentId: enr.id,
        status: enr.status,
        courseId: enr.courseId,
        courseVersionId: enr.courseVersionId,
        title: enr.courseVersion.course.title,
        description: enr.courseVersion.course.description,
        versionNumber: enr.courseVersion.versionNumber,
        hasAssessment: enr.courseVersion.assessmentVer?.status === "PUBLISHED",
        isAssessmentUnlocked:
          enr.courseVersion.assessmentVer?.status === "PUBLISHED" &&
          enr.status === "ACTIVE" &&
          allPreviousRequiredCompleted &&
          videos.length > 0,
        videos,
      };
    });
  });
}
