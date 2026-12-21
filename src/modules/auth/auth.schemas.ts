import { z } from "zod";

export const loginBodySchema = z.strictObject({
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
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
  accessToken: z.string(),
  user: z.object({
    id: z.string().uuid(),
    organizationId: z.string().uuid(),
    email: z.string().email(),
    fullName: z.string(),
    role: z.enum(["SUPER_ADMIN", "CLIENT_ADMIN", "EMPLOYEE"]),
  }),
});
