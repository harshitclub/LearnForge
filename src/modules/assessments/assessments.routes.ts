import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  authenticate,
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import {
  attemptIdParamsSchema,
  courseVersionAssessmentParamsSchema,
  startAssessmentParamsSchema,
  submitAttemptBodySchema,
  upsertAssessmentBodySchema,
} from "./assessments.schemas.js";
import {
  publishAssessmentVersion,
  startAssessmentAttempt,
  submitAssessmentAttempt,
  upsertDraftAssessment,
} from "./assessments.service.js";

export async function assessmentRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/courses/:courseId/versions/:versionId/assessment",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: courseVersionAssessmentParamsSchema,
        body: upsertAssessmentBodySchema,
        response: {
          201: z.object({
            id: z.string().uuid(),
            assessmentId: z.string().uuid(),
            courseVersionId: z.string().uuid(),
            versionNumber: z.number(),
            passingScorePercent: z.number(),
            maxAttempts: z.number(),
            timeLimitMinutes: z.number(),
            status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]),
            questionCount: z.number(),
          }),
        },
      },
    },
    async (req, reply) => {
      const saved = await upsertDraftAssessment(
        req.actor!,
        req.params.courseId,
        req.params.versionId,
        req.body,
      );
      return reply.status(201).send(saved);
    },
  );

  r.post(
    "/courses/:courseId/versions/:versionId/assessment/publish",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: courseVersionAssessmentParamsSchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]),
            versionNumber: z.number(),
          }),
        },
      },
    },
    async (req) => {
      return publishAssessmentVersion(
        req.actor!,
        req.params.courseId,
        req.params.versionId,
      );
    },
  );

  r.post(
    "/learn/courses/:courseId/assessments/start",
    {
      preHandler: [authenticate],
      schema: {
        params: startAssessmentParamsSchema,
        response: {
          201: z.object({
            attemptId: z.string().uuid(),
            assessmentVersionId: z.string().uuid(),
            timeLimitMinutes: z.number(),
            passingScorePercent: z.number(),
            remainingAttemptsAfterThis: z.number(),
            expiresAt: z.string(),
            questions: z.array(
              z.object({
                id: z.string().uuid(),
                orderIndex: z.number(),
                prompt: z.string(),
                options: z.array(
                  z.object({
                    id: z.string().uuid(),
                    label: z.string(),
                  }),
                ),
              }),
            ),
          }),
        },
      },
    },
    async (req, reply) => {
      const attempt = await startAssessmentAttempt(req.actor!, req.params.courseId);
      return reply.status(201).send(attempt);
    },
  );

  r.post(
    "/learn/assessments/attempts/:attemptId/submit",
    {
      preHandler: [authenticate],
      schema: {
        params: attemptIdParamsSchema,
        body: submitAttemptBodySchema,
        response: {
          200: z.object({
            attemptId: z.string().uuid(),
            scorePercent: z.number(),
            passed: z.boolean(),
            passingScorePercent: z.number(),
            certificateId: z.string().uuid().nullable(),
            verificationCode: z.string().nullable(),
          }),
        },
      },
    },
    async (req) => {
      return submitAssessmentAttempt(
        req.actor!,
        req.params.attemptId,
        req.body.answers,
      );
    },
  );
}
