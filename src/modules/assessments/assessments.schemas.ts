import { z } from "zod";

export const courseVersionAssessmentParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
  versionId: z.string().uuid(),
});

export const upsertAssessmentBodySchema = z.strictObject({
  passingScorePercent: z.number().int().min(1).max(100),
  maxAttempts: z.number().int().min(1).max(20),
  timeLimitMinutes: z.number().int().min(1).max(240),
  questions: z
    .array(
      z.strictObject({
        orderIndex: z.number().int().positive(),
        prompt: z.string().trim().min(3).max(2000),
        options: z
          .array(
            z.strictObject({
              label: z.string().trim().min(1).max(500),
              isCorrect: z.boolean(),
            }),
          )
          .min(2)
          .max(8),
      }),
    )
    .min(1)
    .max(100),
});

export const startAssessmentParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
});

export const attemptIdParamsSchema = z.strictObject({
  attemptId: z.string().uuid(),
});

export const submitAttemptBodySchema = z.strictObject({
  answers: z
    .array(
      z.strictObject({
        questionId: z.string().uuid(),
        optionId: z.string().uuid(),
      }),
    )
    .min(1),
});
