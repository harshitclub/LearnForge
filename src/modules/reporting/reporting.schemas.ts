import { z } from "zod";

export const overviewReportQuerySchema = z.strictObject({
  organizationId: z.string().uuid().optional(),
});

export const auditLogsQuerySchema = z.strictObject({
  organizationId: z.string().uuid().optional(),
  action: z.string().trim().min(1).max(100).optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
