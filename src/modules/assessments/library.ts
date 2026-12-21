import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { withSuperAdminBypassTx, withTenantTx } from "../../infra/prisma.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import { resolveTenantContext } from "../../shared/plugins/tenant.js";
import { NotFoundError, ConflictError } from "../../shared/errors/AppError.js";
import { pageQuery } from "../../shared/pagination.js";
import { authors, logEdit } from "../courses/editor.js";
import { scoredQuestion } from "./assessments.schemas.js";

const uuid = z.string().uuid();
const admins = [
  authenticateAuthoritative,
  requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
];
const scope = z.strictObject({ organizationId: uuid });
const review = z.object({
  breakdown: z.array(
    z.object({
      questionId: uuid,
      selectedOptionId: uuid.nullable(),
      isCorrect: z.boolean(),
    }),
  ),
});
export function libraryRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get(
    "/question-bank",
    {
      preHandler: authors,
      schema: {
        querystring: pageQuery.extend({
          q: z.string().trim().max(120).optional(),
        }),
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { q, limit, cursor } = req.query;
      return withSuperAdminBypassTx(async (tx) => {
        const items = await tx.bankQuestion.findMany({
          where: q ? { prompt: { contains: q, mode: "insensitive" } } : {},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: limit + 1,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        return {
          items: items.slice(0, limit),
          nextCursor: items.length > limit ? items[limit - 1]!.id : null,
        };
      });
    },
  );
  r.post(
    "/question-bank",
    {
      preHandler: authors,
      schema: {
        body: z.strictObject({
          previousId: uuid.optional(),
          question: scoredQuestion,
        }),
      },
    },
    async (req) =>
      withSuperAdminBypassTx(async (tx) => {
        const { previousId, question } = req.body;
        const previous = previousId
          ? await tx.bankQuestion.findUnique({ where: { id: previousId } })
          : null;
        if (previousId && !previous)
          throw new NotFoundError("QUESTION_MISSING", "Question not found.");
        const [saved] = await tx.bankQuestion.createManyAndReturn({
          data: [
            {
              ...question,
              seriesId: previous?.seriesId ?? randomUUID(),
              revision: (previous?.revision ?? 0) + 1,
            },
          ],
          skipDuplicates: true,
        });
        if (!saved)
          throw new ConflictError(
            "QUESTION_CHANGED",
            "A newer revision exists. Select it before revising.",
          );
        await logEdit(
          tx,
          req.actor!,
          "QUESTION_SAVED",
          saved.id,
          "BankQuestion",
        );
        return { id: saved.id, revision: saved.revision };
      }),
  );
  r.get(
    "/submissions",
    {
      preHandler: admins,
      schema: { querystring: pageQuery.extend(scope.shape) },
    },
    async (req) => {
      const { limit, cursor } = req.query;
      const organizationId = resolveTenantContext(
        req.actor!,
        req.query.organizationId,
      );
      return withTenantTx(organizationId, async (tx) => {
        const items = await tx.assessmentAttempt.findMany({
          where: { organizationId, status: "SUBMITTED", id: { gt: cursor } },
          orderBy: { id: "asc" },
          take: limit + 1,
          select: {
            id: true,
            submittedAt: true,
            scorePercent: true,
            passed: true,
            user: { select: { fullName: true, email: true } },
            assessmentVersion: {
              select: {
                courseVersion: {
                  select: {
                    versionNumber: true,
                    course: { select: { title: true } },
                  },
                },
              },
            },
          },
        });
        return {
          items: items.slice(0, limit),
          nextCursor: items.length > limit ? items[limit - 1]!.id : null,
        };
      });
    },
  );
  r.get(
    "/submissions/:id",
    {
      preHandler: admins,
      schema: { params: z.strictObject({ id: uuid }), querystring: scope },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const organizationId = resolveTenantContext(
        req.actor!,
        req.query.organizationId,
      );
      return withTenantTx(organizationId, async (tx) => {
        const attempt = await tx.assessmentAttempt.findFirst({
          where: { id: req.params.id, organizationId, status: "SUBMITTED" },
          select: {
            gradingSnapshot: true,
            assessmentVersion: {
              select: {
                questions: {
                  orderBy: { orderIndex: "asc" },
                  include: { options: true },
                },
              },
            },
          },
        });
        if (!attempt)
          throw new NotFoundError("ATTEMPT_MISSING", "Submission not found.");
        const snapshot = review.safeParse(attempt.gradingSnapshot);
        const answers = snapshot.success ? snapshot.data.breakdown : [];
        return {
          questions: attempt.assessmentVersion.questions.map((q) => {
            const answer = answers.find((a) => a.questionId === q.id);
            return {
              prompt: q.prompt,
              points: q.points,
              selected:
                q.options.find((o) => o.id === answer?.selectedOptionId)
                  ?.label ?? null,
              correct: answer?.isCorrect ?? null,
              explanation:
                req.actor!.role === "SUPER_ADMIN" ? q.explanation : null,
            };
          }),
        };
      });
    },
  );
}
