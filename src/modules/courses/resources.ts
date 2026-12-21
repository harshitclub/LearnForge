import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import { authenticateAuthoritative } from "../../shared/plugins/auth.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";
import {
  NotFoundError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import { authors, logEdit, moduleName, versionPath } from "./editor.js";
import { versionParamsSchema } from "./courses.schemas.js";
import { lockDraft } from "./draft.js";
import { scoredQuestion, storedQuestion } from "../assessments/assessments.schemas.js";
import { requireLicense } from "../enrollments/enrollments.service.js";

const uuid = z.string().uuid();
const path = versionPath + "/resources",
  learner = "/learn/courses/:courseId/resources";
const params = z.strictObject({ courseId: uuid });
const target = params.extend({ id: uuid });
const base = z.strictObject({
  title: z.string().trim().min(2).max(160),
  moduleName,
});
const quiz = z.array(storedQuestion).min(1).max(30);
const body = z.discriminatedUnion("kind", [
  base.extend({
    kind: z.literal("PDF"),
    file: z.string().base64().max(6990508),
  }),
  base.extend({
    kind: z.literal("READING"),
    content: z.string().trim().min(1).max(50000),
  }),
  base.extend({ kind: z.literal("PRACTICE"), quiz: z.array(scoredQuestion).min(1).max(30) }),
]);
const summary = {
  id: true,
  title: true,
  moduleName: true,
  kind: true,
} as const;
const orderBy = [{ createdAt: "asc" as const }, { id: "asc" as const }];
const missing = () =>
  new NotFoundError("RESOURCE_NOT_FOUND", "Material not available.");
async function access(
  tx: TxClient,
  actor: AuthenticatedActor,
  courseId: string,
) {
  const { organizationId, userId } = actor;
  await requireLicense(tx, organizationId, courseId);
  const enrollment = await tx.courseEnrollment.findFirst({
    where: {
      courseId,
      organizationId,
      userId,
      status: { in: ["ACTIVE", "COMPLETED"] },
      courseVersion: { status: "PUBLISHED" },
    },
    select: { courseVersionId: true },
  });
  if (!enrollment) throw missing();
  return enrollment.courseVersionId;
}
async function read(tx: TxClient, courseVersionId: string, id: string) {
  const item = await tx.courseResource.findFirst({
    where: { id, courseVersionId },
    select: { ...summary, content: true, file: true, quiz: true },
  });
  if (!item) throw missing();
  return {
    id,
    title: item.title,
    content: item.content,
    kind: item.kind,
    file: item.file ? Buffer.from(item.file).toString("base64") : null,
    questions:
      item.kind === "PRACTICE"
        ? quiz
            .parse(item.quiz)
            .map((q) => ({
              prompt: q.prompt,
              points: q.points,
              options: q.options.map((o) => o.label),
            }))
        : [],
  };
}
export function resourceRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get(
    path,
    { preHandler: authors, schema: { params: versionParamsSchema } },
    async (req) =>
      withSuperAdminBypassTx((tx) =>
        tx.courseResource.findMany({
          where: {
            courseVersionId: req.params.versionId,
            courseVersion: { courseId: req.params.courseId },
          },
          select: summary,
          orderBy,
        }),
      ),
  );
  r.post(
    path,
    {
      preHandler: authors,
      bodyLimit: 7200000,
      schema: { params: versionParamsSchema, body },
    },
    async (req) => {
      const { courseId, versionId } = req.params;
      const data = req.body;
      const file =
        data.kind === "PDF" ? Buffer.from(data.file, "base64") : null;
      if (
        file &&
        (file.length > 5242880 ||
          file.subarray(0, 5).toString() !== "%PDF-" ||
          !file.subarray(-1024).includes("%%EOF"))
      )
        throw new ValidationError("Choose a valid PDF up to 5 MB.");
      return withSuperAdminBypassTx(async (tx) => {
        await lockDraft(tx, courseId, versionId);
        const saved = await tx.courseResource.create({
          data: {
            courseVersionId: versionId,
            title: data.title,
            moduleName: data.moduleName,
            kind: data.kind,
            file,
            content: data.kind === "READING" ? data.content : null,
            ...(data.kind === "PRACTICE" ? { quiz: data.quiz } : {}),
          },
          select: summary,
        });
        await logEdit(
          tx,
          req.actor!,
          "MATERIAL_ADDED",
          saved.id,
          "CourseResource",
        );
        return saved;
      });
    },
  );
  const material = versionParamsSchema.extend({ id: uuid });
  r.get(
    path + "/:id",
    { preHandler: authors, schema: { params: material } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { courseId, versionId, id } = req.params;
      return withSuperAdminBypassTx(async (tx) => {
        if (
          !(await tx.courseVersion.findFirst({
            where: { id: versionId, courseId },
          }))
        )
          throw missing();
        return read(tx, versionId, id);
      });
    },
  );
  r.delete(
    path + "/:id",
    { preHandler: authors, schema: { params: material } },
    async (req) =>
      withSuperAdminBypassTx(async (tx) => {
        const { courseId, versionId, id } = req.params;
        await lockDraft(tx, courseId, versionId);
        if (
          !(
            await tx.courseResource.deleteMany({
              where: { id, courseVersionId: versionId },
            })
          ).count
        )
          throw missing();
        await logEdit(tx, req.actor!, "MATERIAL_REMOVED", id, "CourseResource");
        return { id };
      }),
  );
  const preHandler = [authenticateAuthoritative];
  r.get(learner, { preHandler, schema: { params } }, async (req) => {
    const actor = req.actor!;
    return withTenantTx(actor.organizationId, async (tx) => {
      const courseVersionId = await access(tx, actor, req.params.courseId);
      return tx.courseResource.findMany({
        where: { courseVersionId },
        orderBy,
        select: {
          ...summary,
          progress: {
            where: { userId: actor.userId },
            select: { completedAt: true, bestScore: true },
          },
        },
      });
    });
  });
  r.get(
    learner + "/:id",
    { preHandler, schema: { params: target } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const actor = req.actor!;
      return withTenantTx(actor.organizationId, async (tx) =>
        read(tx, await access(tx, actor, req.params.courseId), req.params.id),
      );
    },
  );
  r.post(
    learner + "/:id/complete",
    {
      preHandler,
      schema: {
        params: target,
        body: z.strictObject({
          answers: z.array(z.number().int().min(0).max(7)).max(30).default([]),
        }),
      },
    },
    async (req) => {
      const actor = req.actor!,
        { organizationId, userId } = actor,
        resourceId = req.params.id;
      return withTenantTx(organizationId, async (tx) => {
        const courseVersionId = await access(tx, actor, req.params.courseId);
        const item = await tx.courseResource.findFirst({
          where: { id: resourceId, courseVersionId },
          select: { kind: true, quiz: true },
        });
        if (!item) throw missing();
        const questions = item.kind === "PRACTICE" ? quiz.parse(item.quiz) : [];
        const { answers } = req.body;
        if (
          questions.length !== answers.length ||
          questions.some((q, i) => !q.options[answers[i]!])
        )
          throw new ValidationError("Select one answer for each question.");
        let earned = 0,
          total = 0;
        const feedback = questions.map((q, i) => {
          const correct = q.options[answers[i]!]!.isCorrect;
          total += q.points;
          if (correct) earned += q.points;
          return { correct, explanation: q.explanation };
        });
        const score = total ? Math.round((100 * earned) / total) : null;
        await tx.$executeRaw`INSERT INTO "ResourceProgress" (organization_id,user_id,resource_id,best_score) VALUES (${organizationId}::uuid,${userId}::uuid,${resourceId}::uuid,${score}::integer) ON CONFLICT (user_id,resource_id) DO UPDATE SET best_score=GREATEST("ResourceProgress".best_score,EXCLUDED.best_score)`;
        return { score, feedback };
      });
    },
  );
}
