import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { withSuperAdminBypassTx, type TxClient } from "../../infra/prisma.js";
import {
  ConflictError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";
import {
  createCourseBodySchema,
  courseIdParamsSchema,
  versionParamsSchema,
} from "./courses.schemas.js";
import { lockCourse, lockDraft } from "./draft.js";

export const authors = [authenticateAuthoritative, requireRole("SUPER_ADMIN")];
export const versionPath = "/courses/:courseId/versions/:versionId";
export const moduleName = z.string().trim().min(1).max(100);
export function logEdit(
  tx: TxClient,
  actor: AuthenticatedActor,
  action: string,
  targetId: string,
  targetType = "CourseVersion",
) {
  return tx.auditLog.create({
    data: {
      organizationId: actor.organizationId,
      actorId: actor.userId,
      action,
      targetId,
      targetType,
    },
  });
}
const row = z.strictObject({
  videoId: z.string().uuid(),
  isRequired: z.boolean(),
  moduleName,
});
export function editorRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.patch(
    "/courses/:courseId",
    {
      preHandler: authors,
      schema: {
        params: courseIdParamsSchema,
        body: createCourseBodySchema
          .partial()
          .refine((v) => !!v.title || !!v.description),
      },
    },
    async (req) =>
      withSuperAdminBypassTx(async (tx) => {
        const id = req.params.courseId;
        await lockCourse(tx, id);
        const course = await tx.course.update({
          where: { id },
          data: req.body,
          select: { id: true, title: true, description: true },
        });
        await logEdit(tx, req.actor!, "COURSE_EDITED", id, "Course");
        return course;
      }),
  );
  r.post(
    "/courses/:courseId/archive",
    { preHandler: authors, schema: { params: courseIdParamsSchema } },
    async (req) =>
      withSuperAdminBypassTx(async (tx) => {
        const id = req.params.courseId;
        await lockCourse(tx, id);
        await tx.course.update({ where: { id }, data: { status: "ARCHIVED" } });
        await logEdit(tx, req.actor!, "COURSE_ARCHIVED", id, "Course");
        return { id };
      }),
  );
  r.patch(
    versionPath + "/playlist",
    {
      preHandler: authors,
      schema: {
        params: versionParamsSchema,
        body: z.strictObject({
          original: z.array(row).max(1000),
          videos: z.array(row).max(1000),
        }),
      },
    },
    async (req) =>
      withSuperAdminBypassTx(async (tx) => {
        const { courseId, versionId } = req.params;
        await lockDraft(tx, courseId, versionId);
        const { original, videos } = req.body;
        const previous = await tx.courseVersionVideo.findMany({
          where: { courseVersionId: versionId },
          orderBy: { orderIndex: "asc" },
        });
        if (
          previous.length !== original.length ||
          previous.some(
            (v, i) =>
              v.videoId !== original[i]!.videoId ||
              v.isRequired !== original[i]!.isRequired ||
              v.moduleName !== original[i]!.moduleName,
          )
        )
          throw new ConflictError(
            "PLAYLIST_CHANGED",
            "The playlist changed. Reload before editing.",
          );
        const byVideo = new Map(previous.map((v) => [v.videoId, v]));
        if (
          new Set(videos.map((v) => v.videoId)).size !== videos.length ||
          videos.some((v) => !byVideo.has(v.videoId))
        )
          throw new ValidationError("Use each attached video at most once.");
        await tx.courseVersionVideo.deleteMany({
          where: { courseVersionId: versionId },
        });
        if (videos.length)
          await tx.courseVersionVideo.createMany({
            data: videos.map((v, i) => ({
              ...v,
              id: byVideo.get(v.videoId)!.id,
              courseVersionId: versionId,
              orderIndex: i + 1,
            })),
          });
        await logEdit(tx, req.actor!, "PLAYLIST_UPDATED", versionId);
        return { id: versionId };
      }),
  );
}
