import { z } from "zod";

export const createCourseBodySchema = z.strictObject({
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().min(10).max(2000),
});

export const courseIdParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
});

export const versionParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
  versionId: z.string().uuid(),
});

export const grantAccessBodySchema = z.strictObject({
  organizationId: z.string().uuid(),
});

export const accessOrgParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
  organizationId: z.string().uuid(),
});
