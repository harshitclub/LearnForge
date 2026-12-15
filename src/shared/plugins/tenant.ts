import { ForbiddenError, ValidationError } from "../errors/AppError.js";

export type ActorRole = "SUPER_ADMIN" | "CLIENT_ADMIN" | "EMPLOYEE";

export interface AuthenticatedActor {
  userId: string;
  organizationId: string;
  role: ActorRole;
}

/**
 * Resolves the authoritative target organizationId for an operation.
 * - EMPLOYEE and CLIENT_ADMIN are strictly locked to their JWT organizationId.
 * - SUPER_ADMIN may specify a targetOrganizationId to act on behalf of a client org.
 */
export function resolveTenantContext(
  actor: AuthenticatedActor,
  requestedOrgId?: string,
): string {
  if (actor.role === "SUPER_ADMIN") {
    return requestedOrgId ?? actor.organizationId;
  }

  if (requestedOrgId && requestedOrgId !== actor.organizationId) {
    throw new ForbiddenError(
      "TENANT_MISMATCH",
      "Cross-organization access is not permitted",
    );
  }

  if (!actor.organizationId) {
    throw new ValidationError("Missing organization context");
  }

  return actor.organizationId;
}
