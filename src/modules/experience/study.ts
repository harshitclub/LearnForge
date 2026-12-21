import {activeLicense} from "../courses/license.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { withTenantTx, type TxClient } from "../../infra/prisma.js";
import { requireLicense } from "../enrollments/enrollments.service.js";
import { employee, admin, params, id, scope, scoped } from "./shared.js";

async function enrolled(
  tx: TxClient,
  organizationId: string,
  userId: string,
  courseId: string,
) {
  await requireLicense(tx, organizationId, courseId);
  const row = await tx.courseEnrollment.findFirst({
    where: {
      organizationId,
      userId,
      courseId,
      status: { in: ["COMPLETED", "ACTIVE"] },
    },
  });
  if (!row)
    throw new NotFoundError("ENROLLMENT_REQUIRED", "No accessible enrollment.");
  return row;
}
export function studyRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get("/learn/journal", { preHandler: employee }, (req) => {
    const { organizationId, userId } = req.actor!;
    return withTenantTx(organizationId, async (tx) => {
      const items = await tx.lessonJournal.findMany({
        where: {
          organizationId,
          userId,
          lesson: {
            courseVersion: {
              course: { accesses: { some: activeLicense(organizationId) } },
              enrollments: {
                some: { organizationId, userId, status: { not: "REVOKED" } },
              },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        select: {
          note: true,
          bookmarked: true,
          lesson: {
            select: {
              videoId: true,
              video: { select: { title: true } },
              courseVersion: {
                select: { courseId: true, course: { select: { title: true } } },
              },
            },
          },
        },
      });
      return items.map(({ lesson, ...j }) => ({
        ...j,
        courseId: lesson.courseVersion.courseId,
        course: lesson.courseVersion.course.title,
        videoId: lesson.videoId,
        title: lesson.video.title,
      }));
    });
  });
  r.post(
    "/learn/journal",
    {
      preHandler: employee,
      schema: {
        body: z.strictObject({
          courseId: id,
          videoId: id,
          note: z.string().trim().max(6000),
          bookmarked: z.boolean(),
        }),
      },
    },
    (req) => {
      const { organizationId, userId } = req.actor!,
        { courseId, videoId, note, bookmarked } = req.body;
      return withTenantTx(organizationId, async (tx) => {
        const { courseVersionId } = await enrolled(
          tx,
          organizationId,
          userId,
          courseId,
        );
        const lesson = await tx.courseVersionVideo.findUnique({
          where: { courseVersionId_videoId: { courseVersionId, videoId } },
        });
        if (!lesson) throw new NotFoundError("NO_LESSON", "No such lesson.");
        const prior = await tx.courseVersionVideo.findMany({
          where: {
            courseVersionId,
            isRequired: true,
            orderIndex: { lt: lesson.orderIndex },
          },
          select: { videoId: true },
        });
        if (
          prior.length &&
          (await tx.videoProgress.count({
            where: {
              organizationId,
              userId,
              courseVersionId,
              isCompleted: true,
              videoId: { in: prior.map((v) => v.videoId) },
            },
          })) !== prior.length
        )
          throw new ConflictError(
            "LOCKED",
            "Finish the earlier required lessons.",
          );
        const key = { organizationId, userId, lessonId: lesson.id };
        if (!note && !bookmarked)
          return tx.lessonJournal.deleteMany({ where: key });
        return tx.lessonJournal.upsert({
          where: { organizationId_userId_lessonId: key },
          create: { ...key, note, bookmarked },
          update: { note, bookmarked },
          select: { id: true },
        });
      });
    },
  );
  r.get(
    "/learn/feedback/:id",
    { preHandler: employee, schema: { params } },
    (req) => {
      const { organizationId, userId } = req.actor!,
        courseId = req.params.id;
      return withTenantTx(organizationId, async (tx) => {
        await enrolled(tx, organizationId, userId, courseId);
        return {
          mine: await tx.courseFeedback.findFirst({
            where: { organizationId, userId, courseId },
            select: { rating: true, review: true },
          }),
        };
      });
    },
  );
  r.post(
    "/learn/feedback/:id",
    {
      preHandler: employee,
      schema: {
        params,
        body: z.strictObject({
          rating: z.number().int().min(1).max(5),
          review: z.string().trim().max(2000),
        }),
      },
    },
    (req) => {
      const { organizationId, userId } = req.actor!,
        courseId = req.params.id;
      return withTenantTx(organizationId, async (tx) => {
        const enrollment = await enrolled(tx, organizationId, userId, courseId);
        if (enrollment.status !== "COMPLETED")
          throw new ConflictError(
            "INCOMPLETE",
            "Complete the course to leave feedback.",
          );
        const key = { organizationId, userId, courseId };
        return tx.courseFeedback.upsert({
          where: { organizationId_userId_courseId: key },
          create: { ...key, ...req.body },
          update: req.body,
          select: { id: true },
        });
      });
    },
  );
  r.get(
    "/course-feedback",
    { preHandler: admin, schema: { querystring: scope } },
    (req) =>
      scoped(req.actor!, req.query, (tx, organizationId) =>
        tx.courseFeedback.findMany({
          where: { organizationId },
          select: {
            rating: true,
            review: true,
            updatedAt: true,
            id: true,
            course: { select: { title: true } },
          },
          orderBy: { updatedAt: "desc" },
        }),
      ),
  );
}
