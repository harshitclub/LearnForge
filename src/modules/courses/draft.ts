import type { TxClient } from "../../infra/prisma.js";
import { NotFoundError, ConflictError } from "../../shared/errors/AppError.js";

// Lock the parent first for each draft mutation and publication.
export async function lockCourse(tx: TxClient, id: string) {
  const [course] = await tx.$queryRaw<
    { status: string }[]
  >`SELECT status FROM "Course" WHERE id=${id}::uuid FOR UPDATE`;
  if (!course) throw new NotFoundError("COURSE_NOT_FOUND", "Course not found");
  if (course.status === "ARCHIVED")
    throw new ConflictError(
      "COURSE_ARCHIVED",
      "Archived courses are read-only.",
    );
}
export async function lockDraft(
  tx: TxClient,
  courseId: string,
  versionId: string,
) {
  await lockCourse(tx, courseId);
  const [version] = await tx.$queryRaw<
    { status: string }[]
  >`SELECT status FROM "CourseVersion" WHERE id=${versionId}::uuid AND course_id=${courseId}::uuid FOR UPDATE`;
  if (!version)
    throw new NotFoundError(
      "COURSE_VERSION_NOT_FOUND",
      "Course version not found",
    );
  if (version.status !== "DRAFT")
    throw new ConflictError(
      "VERSION_IMMUTABLE",
      "Published versions are read-only.",
    );
}
