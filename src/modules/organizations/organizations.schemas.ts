import { z } from "zod";

export const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    "Enter a domain such as company.com",
  );

export const createOrgBodySchema = z.strictObject({
  name: z.string().trim().min(2).max(120),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]+$/)
    .min(2)
    .max(64),
  maxEmployees: z.number().int().min(0).max(1_000_000),
  canUploadCourses: z.boolean().optional().default(false),
  allowedDomains: z.array(domainSchema).max(20).optional().default([]),
  initialAdminEmail: z.string().trim().email(),
});

export const updateOrgBodySchema = z.strictObject({
  name: z.string().trim().min(2).max(120).optional(),
  maxEmployees: z.number().int().min(0).max(1_000_000).optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  canUploadCourses: z.boolean().optional(),
});

export const orgIdParamsSchema = z.strictObject({
  id: z.string().uuid(),
});

export const listOrgsQuerySchema = z.strictObject({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const seatStatsSchema = z.object({
  maxEmployees: z.number(),
  activeEmployees: z.number(),
  pendingInvitations: z.number(),
  consumedSeats: z.number(),
  remainingSeats: z.number(),
});

export const orgResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  status: z.enum(["ACTIVE", "SUSPENDED"]),
  maxEmployees: z.number(),
  canUploadCourses: z.boolean(),
  domains: z.array(z.string()),
  seatStats: seatStatsSchema,
  createdAt: z.string(),
});

export type CreateOrgInput = z.infer<typeof createOrgBodySchema>;
export type UpdateOrgInput = z.infer<typeof updateOrgBodySchema>;
