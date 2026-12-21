import { z } from "zod";

export const courseVersionAssessmentParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
  versionId: z.string().uuid(),
});

export const questionSchema = z.strictObject({
  prompt: z.string().trim().min(3).max(2000),
  explanation: z.string().trim().max(2000).default(""),
  points: z.number().int().min(1).max(100).default(1),
  options: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(500),
        isCorrect: z.boolean(),
      }),
    )
    .min(2)
    .max(8),
});
export function distinctAnswers(options: { label: string }[]) {
  const labels = options.map((o) =>
    o.label.normalize("NFC").trim().replace(/\s+/g, " "),
  );
  return new Set(labels).size === labels.length;
}
// Existing published practice questions must remain readable.
export const storedQuestion = questionSchema.refine(
  (q) => q.options.filter((o) => o.isCorrect).length === 1,
  "Choose one correct answer.",
);
export const scoredQuestion = storedQuestion.refine(
  (q) => distinctAnswers(q.options),
  "Use distinct answer choices.",
);
export const upsertAssessmentBodySchema = z.strictObject({
  passingScorePercent: z.number().int().min(1).max(100),
  maxAttempts: z.number().int().min(1).max(20),
  timeLimitMinutes: z.number().int().min(1).max(240),
  questions: z
    .array(questionSchema.extend({ orderIndex: z.number().int().positive() }))
    .min(1)
    .max(100)
    .refine(
      (rows) => new Set(rows.map((q) => q.orderIndex)).size === rows.length,
      "Question order must be unique.",
    ),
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
    .min(1)
    .max(100),
});
