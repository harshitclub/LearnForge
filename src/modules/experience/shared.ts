import { z } from "zod";
import { withTenantTx, type TxClient } from "../../infra/prisma.js";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";
import { NotFoundError } from "../../shared/errors/AppError.js";
export const employee = [authenticateAuthoritative, requireRole("EMPLOYEE")];
export const admin = [
  authenticateAuthoritative,
  requireRole("CLIENT_ADMIN", "SUPER_ADMIN"),
];
export const client = [authenticateAuthoritative, requireRole("CLIENT_ADMIN")];
export const id = z.uuid();
export const params = z.strictObject({ id });
export const scope = z.strictObject({ organizationId: id.optional() });
export function scoped<T>(
  actor: AuthenticatedActor,
  query: { organizationId?: string },
  fn: (tx: TxClient, org: string) => Promise<T>,
) {
  const org = resolveTenantContext(actor, query.organizationId);
  return withTenantTx(org, (tx) => fn(tx, org));
}
export function audit(
  tx: TxClient,
  organizationId: string,
  actorId: string,
  action: string,
  targetType: string,
  targetId: string,
) {
  return tx.auditLog.create({
    data: { organizationId, actorId, action, targetType, targetId },
  });
}
export async function available(
  tx: TxClient,
  organizationId: string,
  courseId: string,
) {
  const [course] = await tx.$queryRaw<
    { title: string }[]
  >`SELECT c.title FROM "Course" c
JOIN "OrganizationCourseAccess" a ON a.course_id=c.id
WHERE (a.expires_at IS NULL OR a.expires_at>now()) AND a.organization_id=${organizationId}::uuid AND c.id=${courseId}::uuid AND c.status='ACTIVE'
AND EXISTS (SELECT 1 FROM "CourseVersion" WHERE course_id=c.id AND status='PUBLISHED') FOR SHARE OF c,a`;
  if (!course)
    throw new NotFoundError(
      "UNAVAILABLE",
      "This course is no longer available.",
    );
  return course;
}
