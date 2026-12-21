import { z } from "zod";

export const initVideoUploadBodySchema = z.strictObject({
  title: z.string().trim().min(2).max(160),
  contentType: z.literal("video/mp4"),
  expectedBytes: z
    .number()
    .int()
    .positive()
    .max(2 * 1024 * 1024 * 1024),
  durationSeconds: z.number().int().positive().max(14_400).default(300),
});

export const videoIdParamsSchema = z.strictObject({
  videoId: z.string().uuid(),
});

export const confirmVideoUploadBodySchema = z.strictObject({
  durationSeconds: z.number().int().positive().max(14_400).optional(),
});

export const attachVideoBodySchema = z.strictObject({
  videoId: z.string().uuid(),
  orderIndex: z.number().int().positive(),
  isRequired: z.boolean().default(true),
});

export const courseVersionParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
  versionId: z.string().uuid(),
});
