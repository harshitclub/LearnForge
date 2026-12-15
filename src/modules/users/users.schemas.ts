import { z } from "zod";

export const inviteUserBodySchema = z.strictObject({
  email: z.string().trim().email(),
  role: z.enum(["CLIENT_ADMIN", "EMPLOYEE"]).default("EMPLOYEE"),
  organizationId: z.string().uuid().optional(),
});

export const updateUserStatusBodySchema = z.strictObject({
  status: z.enum(["ACTIVE", "DISABLED"]),
  organizationId: z.string().uuid().optional(),
});

export const userIdParamsSchema = z.strictObject({
  id: z.string().uuid(),
});

export const inviteResponseSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  email: z.string().email(),
  role: z.enum(["CLIENT_ADMIN", "EMPLOYEE"]),
  status: z.enum(["PENDING", "ACCEPTED", "EXPIRED", "CANCELLED"]),
  expiresAt: z.string(),
});
