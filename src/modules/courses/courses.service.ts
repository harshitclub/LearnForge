import {activeLicense} from "../courses/license.js";
import {lockCourse} from "./draft.js";
import { withSuperAdminBypassTx, withTenantTx } from "../../infra/prisma.js";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";

export async function createCourse(
  actor: AuthenticatedActor,
  input: { title: string; description: string },
) {
  return withSuperAdminBypassTx(async (tx) => {
    const course = await tx.course.create({
      data: {
        organizationId: null,
        title: input.title,
        description: input.description,
        status: "DRAFT",
        versions: {
          create: {
            versionNumber: 1,
            status: "DRAFT",
          },
        },
      },
      include: { versions: true },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "COURSE_CREATED",
        targetType: "Course",
        targetId: course.id,
        metadata: { title: course.title },
      },
    });

    return {
      id: course.id,
      title: course.title,
      description: course.description,
      status: course.status,
      versions: course.versions.map((v) => ({
        id: v.id,
        versionNumber: v.versionNumber,
        status: v.status,
        publishedAt: v.publishedAt?.toISOString() ?? null,
      })),
    };
  });
}

export async function listCourses(
  actor: AuthenticatedActor,
  page: import("../../shared/pagination.js").PageQuery = { limit: 50 },
) {
  if (actor.role === "SUPER_ADMIN") {
    return withSuperAdminBypassTx(async (tx) => {
      const courses = await tx.course.findMany({
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
        take: page.limit,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: {
          versions: { orderBy: { versionNumber: "desc" } },
          _count: { select: { accesses: {where:activeLicense()} } },
        },
      });
      return courses.map((c) => ({
        id: c.id,
        title: c.title,
        description: c.description,
        status: c.status,
        licensedOrganizationsCount: c._count.accesses,
        versions: c.versions.map((v) => ({
          id: v.id,
          versionNumber: v.versionNumber,
          status: v.status,
          publishedAt: v.publishedAt?.toISOString() ?? null,
        })),
      }));
    });
  }

  return withTenantTx(actor.organizationId, async (tx) => {
    const accesses = await tx.organizationCourseAccess.findMany({
      take: page.limit,
      orderBy: { courseId: "asc" },
      where: { ...activeLicense(actor.organizationId), courseId: { gt: page.cursor } },
      include: {
        course: {
          include: {
            versions: {
              where: { status: "PUBLISHED" },
              orderBy: { versionNumber: "desc" },
            },
          },
        },
      },
    });
    return accesses.map((a) => ({
      id: a.course.id,
      title: a.course.title,
      description: a.course.description,
      status: a.course.status,
      licensedOrganizationsCount: 1,
      versions: a.course.versions.map((v) => ({
        id: v.id,
        versionNumber: v.versionNumber,
        status: v.status,
        publishedAt: v.publishedAt?.toISOString() ?? null,
      })),
    }));
  });
}

export async function getCourseDetail(actor: AuthenticatedActor, courseId: string) {
  if (actor.role === "SUPER_ADMIN") {
    return withSuperAdminBypassTx(async (tx) => {
      const course = await tx.course.findUnique({
        where: { id: courseId },
        include: {
          versions: { orderBy: { versionNumber: "desc" } },
          accesses: { where:activeLicense(),select: { organizationId: true, grantedAt: true } },
        },
      });
      if (!course) {
        throw new NotFoundError("COURSE_NOT_FOUND", "Course not found");
      }
      return {
        id: course.id,
        title: course.title,
        description: course.description,
        status: course.status,
        versions: course.versions.map((v) => ({
          id: v.id,
          versionNumber: v.versionNumber,
          status: v.status,
          publishedAt: v.publishedAt?.toISOString() ?? null,
        })),
        licensedOrganizationIds: course.accesses.map((a) => a.organizationId),
      };
    });
  }

  return withTenantTx(actor.organizationId, async (tx) => {
    const access = await tx.organizationCourseAccess.findUnique({
      where: {
        ...activeLicense(),
        organizationId_courseId: {
          organizationId: actor.organizationId,
          courseId,
        },
      },
      include: {
        course: {
          include: {
            versions: {
              where: { status: "PUBLISHED" },
              orderBy: { versionNumber: "desc" },
            },
          },
        },
      },
    });
    if (!access) {
      throw new ForbiddenError(
        "COURSE_NOT_LICENSED",
        "Your organization is not licensed for this course",
      );
    }
    return {
      id: access.course.id,
      title: access.course.title,
      description: access.course.description,
      status: access.course.status,
      versions: access.course.versions.map((v) => ({
        id: v.id,
        versionNumber: v.versionNumber,
        status: v.status,
        publishedAt: v.publishedAt?.toISOString() ?? null,
      })),
      licensedOrganizationIds: [actor.organizationId],
    };
  });
}

export function getAuthoringVersion(courseId: string, versionId: string) {
  return withSuperAdminBypassTx(async (tx) => {
    const version = await tx.courseVersion.findFirst({
      where: { id: versionId, courseId },
      select: {
        id: true, versionNumber: true, status: true,
        videos: {
          orderBy: { orderIndex: "asc" },
          select: {
            orderIndex: true, isRequired: true,moduleName:true,
            video: { select: { id: true, title: true, durationSeconds: true, status: true } },
          },
        },
        assessmentVer: {
          select: {
            status: true, passingScorePercent: true, maxAttempts: true, timeLimitMinutes: true,
            questions: {
              orderBy: { orderIndex: "asc" },
              select: {
                orderIndex: true, prompt: true,points:true,explanation:true,
                options: { select: { label: true, isCorrect: true } },
              },
            },
          },
        },
      },
    });
    if (!version) throw new NotFoundError("COURSE_VERSION_NOT_FOUND", "Course version not found");
    return version;
  });
}

export async function createCourseVersion(actor: AuthenticatedActor, courseId: string) {
  return withSuperAdminBypassTx(async (tx) => {
    await lockCourse(tx,courseId);
    const latest = await tx.courseVersion.findFirst({
      where: { courseId },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });

    const nextVersionNumber = (latest?.versionNumber ?? 0) + 1;
    const version = await tx.courseVersion.create({
      data: {
        courseId,
        versionNumber: nextVersionNumber,
        status: "DRAFT",
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "COURSE_VERSION_CREATED",
        targetType: "CourseVersion",
        targetId: version.id,
        metadata: { courseId, versionNumber: nextVersionNumber },
      },
    });

    return {
      id: version.id,
      courseId: version.courseId,
      versionNumber: version.versionNumber,
      status: version.status,
      publishedAt: null as string | null,
    };
  });
}

export async function publishCourseVersion(
  actor: AuthenticatedActor,
  courseId: string,
  versionId: string,
) {
  return withSuperAdminBypassTx(async (tx) => {
    await lockCourse(tx,courseId);
    await tx.$queryRaw`SELECT id FROM "CourseVersion" WHERE id = ${versionId}::uuid AND course_id = ${courseId}::uuid FOR UPDATE`;
    const version = await tx.courseVersion.findFirst({
      where: { id: versionId, courseId },
      include: {
        assessmentVer:{select:{status:true}},course: { select: { title: true, description: true, status: true } },
        videos: {
          include: { video: { select: { status: true } } },
        },
      },
    });
    if (!version) {
      throw new NotFoundError("COURSE_VERSION_NOT_FOUND", "Course version not found");
    }
    if (version.status === "PUBLISHED") {
      throw new ConflictError(
        "VERSION_ALREADY_PUBLISHED",
        "Published course versions are immutable",
      );
    }
    if (version.status !== "DRAFT") {
      throw new ConflictError("VERSION_NOT_DRAFT", "Only DRAFT course versions can be published");
    }
    if (version.course.status === "ARCHIVED") {
      throw new AppError(400, "COURSE_ARCHIVED", "Cannot publish a version of an archived course");
    }
    if(version.assessmentVer&&version.assessmentVer.status!=="PUBLISHED")throw new ConflictError("ASSESSMENT_DRAFT","Publish the assessment first.");
    if (version.videos.length === 0) {
      throw new AppError(
        400,
        "COURSE_VERSION_EMPTY",
        "Cannot publish a course version with no playlist videos",
      );
    }
    const hasInvalidVideo = version.videos.some((v) => v.video.status !== "READY");
    if (hasInvalidVideo) {
      throw new AppError(
        400,
        "COURSE_VERSION_INVALID_VIDEO",
        "All lesson videos must be ready",
      );
    }

    const now = new Date();
    const updated = await tx.courseVersion.update({
      where: { id: version.id },
      data: { status: "PUBLISHED", publishedAt: now },
    });

    await tx.course.updateMany({
      where: { id: courseId, status: "DRAFT" },
      data: { status: "ACTIVE" },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "COURSE_VERSION_PUBLISHED",
        targetType: "CourseVersion",
        targetId: updated.id,
        metadata: { courseId, versionNumber: updated.versionNumber },
      },
    });

    return {
      id: updated.id,
      courseId: updated.courseId,
      versionNumber: updated.versionNumber,
      status: updated.status,
      publishedAt: updated.publishedAt?.toISOString() ?? null,
    };
  });
}

export async function grantCourseAccess(
  actor: AuthenticatedActor,
  courseId: string,
  organizationId: string,
) {
  return withSuperAdminBypassTx(async (tx) => {
    await lockCourse(tx,courseId);
    const [course, org] = await Promise.all([
      tx.course.findUnique({ where: { id: courseId }, select: { id: true } }),
      tx.organization.findUnique({ where: { id: organizationId }, select: { id: true } }),
    ]);
    if (!course) throw new NotFoundError("COURSE_NOT_FOUND", "Course not found");
    if (!org) throw new NotFoundError("ORG_NOT_FOUND", "Organization not found");

    const access = await tx.organizationCourseAccess.upsert({
      where: { organizationId_courseId: { organizationId, courseId } },
      create: { organizationId, courseId },
      update: {},
    });
    if(access.expiresAt && access.expiresAt<=new Date()) throw new ConflictError("LICENSE_EXPIRED","Renew this license in Plans & licenses.");

    await tx.auditLog.create({
      data: {
        organizationId,
        actorId: actor.userId,
        action: "COURSE_ACCESS_GRANTED",
        targetType: "OrganizationCourseAccess",
        targetId: access.id,
        metadata: { courseId, organizationId },
      },
    });

    return {
      id: access.id,
      organizationId: access.organizationId,
      courseId: access.courseId,
      grantedAt: access.grantedAt.toISOString(),
    };
  });
}

export async function revokeCourseAccess(
  actor: AuthenticatedActor,
  courseId: string,
  organizationId: string,
) {
  return withSuperAdminBypassTx(async (tx) => {
    const deleted = await tx.organizationCourseAccess.deleteMany({
      where: { organizationId, courseId },
    });
    if (deleted.count === 0) {
      throw new NotFoundError(
        "COURSE_ACCESS_NOT_FOUND",
        "Organization does not hold access to this course",
      );
    }

    await tx.auditLog.create({
      data: {
        organizationId,
        actorId: actor.userId,
        action: "COURSE_ACCESS_REVOKED",
        targetType: "Course",
        targetId: courseId,
        metadata: { organizationId },
      },
    });

    return { revoked: true as const };
  });
}
