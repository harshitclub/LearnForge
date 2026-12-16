import { z } from "zod";

export const certificateIdParamsSchema = z.strictObject({
  certificateId: z.string().uuid(),
});

export const verifyCodeParamsSchema = z.strictObject({
  code: z.string().trim().min(4).max(64),
});

export const regenerateCertificateBodySchema = z.strictObject({
  recipientName: z.string().trim().min(2).max(160),
  reason: z.string().trim().min(3).max(300).optional(),
});

export const revokeCertificateBodySchema = z.strictObject({
  reason: z.string().trim().min(3).max(300),
});
