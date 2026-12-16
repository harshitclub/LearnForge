import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";

export async function enrollUserInCourse(
  actor: AuthenticatedActor,
  input: { userId: string; courseId: string; organizationId?: string },
) {
  const targetOrgId = resolveTenantContext(actor, input.organizationId);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

  return runInTx(async (tx) => {
    const [targetUser, access, publishedVersion] = await Promise.all([
      tx.user.findFirst({
        where: { id: input.userId, organizationId: targetOrgId },
        select: { id: true, status: true },
      }),
      tx.organizationCourseAccess.findUnique({
        where: {
          organizationId_courseId: {
            organizationId: targetOrgId,
            courseId: input.courseId,
          },
        },
      }),
      tx.courseVersion.findFirst({
        where: { courseId: input.courseId, status: "PUBLISHED" },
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
    if (!access) {
      throw new ForbiddenError(
        "COURSE_NOT_LICENSED",
        "Organization is not licensed for this course",
      );
    }
    if (!publishedVersion) {
      throw new ConflictError(
        "COURSE_NOT_PUBLISHED",
        "Course has no published version available for enrollment",
      );
    }

    const enrollment = await tx.courseEnrollment.upsert({
      where: {
        userId_courseId: { userId: input.userId, courseId: input.courseId },
      },
      create: {
        organizationId: targetOrgId,
        userId: input.userId,
        courseId: input.courseId,
        courseVersionId: publishedVersion.id,
        status: "ACTIVE",
      },
      update: {
        status: "ACTIVE",
        courseVersionId: publishedVersion.id,
      },
    });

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
          courseVersionId: publishedVersion.id,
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
  });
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

export async function listMyCourses(actor: AuthenticatedActor) {
  return withTenantTx(actor.organizationId, async (tx) => {
    const enrollments = await tx.courseEnrollment.findMany({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        status: "ACTIVE",
      },
      include: {
        courseVersion: {
          include: {
            course: { select: { title: true, description: true } },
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

    const progressRows = await tx.videoProgress.findMany({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
      },
    });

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
        enrollmentId: enr.id,
        courseId: enr.courseId,
        courseVersionId: enr.courseVersionId,
        title: enr.courseVersion.course.title,
        description: enr.courseVersion.course.description,
        isAssessmentUnlocked: allPreviousRequiredCompleted && videos.length > 0,
        videos,
      };
    });
  });
}
