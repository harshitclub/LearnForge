import { z } from "zod";

export const createEnrollmentBodySchema = z.strictObject({
  reactivate: z.boolean().optional(),
  userId: z.string().uuid(),
  courseId: z.string().uuid(),
  organizationId: z.string().uuid().optional(),
});

export const enrollmentIdParamsSchema = z.strictObject({
  enrollmentId: z.string().uuid(),
});

export const revokeEnrollmentBodySchema = z.strictObject({
  organizationId: z.string().uuid().optional(),
});
