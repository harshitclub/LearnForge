import { z } from "zod";

export const loginBodySchema = z.strictObject({
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
});

export const mfaVerifyBodySchema = z.strictObject({
  mfaChallengeToken: z.string().min(10),
  code: z.string().trim().min(6).max(32),
});

export const mfaEnableBodySchema = z.strictObject({
  code: z.string().trim().length(6),
});

export const forgotPasswordBodySchema = z.strictObject({
  email: z.string().trim().email(),
});

export const resetPasswordBodySchema = z.strictObject({
  token: z.string().min(16),
  newPassword: z.string().min(8).max(128),
});

export const acceptInviteBodySchema = z.strictObject({
  token: z.string().min(16),
  fullName: z.string().trim().min(2).max(120),
  password: z.string().min(8).max(128),
});

export const signupBodySchema = z.strictObject({
  email: z.string().trim().email(),
  fullName: z.string().trim().min(2).max(120),
  password: z.string().min(8).max(128),
});

export const verifyEmailBodySchema = z.strictObject({
  token: z.string().min(16),
});

export const authSuccessResponseSchema = z.object({
  mfaRequired: z.literal(false).optional(),
  accessToken: z.string(),
  user: z.object({
    id: z.string().uuid(),
    organizationId: z.string().uuid(),
    email: z.string().email(),
    fullName: z.string(),
    role: z.enum(["SUPER_ADMIN", "CLIENT_ADMIN", "EMPLOYEE"]),
  }),
});

export const loginResponseSchema = z.union([
  authSuccessResponseSchema,
  z.object({
    mfaRequired: z.literal(true),
    mfaChallengeToken: z.string(),
  }),
]);
