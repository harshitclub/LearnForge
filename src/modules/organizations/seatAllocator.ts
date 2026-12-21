import type { TxClient } from "../../infra/prisma.js";
import { ForbiddenError, NotFoundError } from "../../shared/errors/AppError.js";

export interface SeatStats {
  maxEmployees: number;
  activeEmployees: number;
  pendingInvitations: number;
  consumedSeats: number;
  remainingSeats: number;
}

export async function countConsumedEmployeeSeats(
  tx: TxClient,
  organizationId: string,
): Promise<{
  activeEmployees: number;
  pendingInvitations: number;
  consumedSeats: number;
}> {
  const now = new Date();
  const [activeEmployees, pendingInvitations] = await Promise.all([
    tx.user.count({
      where: {
        organizationId,
        role: "EMPLOYEE",
        status: { in: ["ACTIVE", "PENDING_VERIFICATION"] },
      },
    }),
    tx.invitation.count({
      where: {
        organizationId,
        role: "EMPLOYEE",
        status: "PENDING",
        expiresAt: { gt: now },
      },
    }),
  ]);

  return {
    activeEmployees,
    pendingInvitations,
    consumedSeats: activeEmployees + pendingInvitations,
  };
}

/**
 * Acquires an exclusive row-level lock (`FOR UPDATE`) on the Organization row
 * and enforces the EMPLOYEE seat limit inside the current transaction.
 * CLIENT_ADMIN accounts and invitations do not consume employee seats.
 */
export async function lockActiveOrg(tx: TxClient, organizationId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string; max_employees: number; status: string }>>`
    SELECT id, max_employees, status
    FROM "Organization"
    WHERE id = ${organizationId}::uuid
    FOR UPDATE
  `;

  const org = rows[0];
  if (!org) {
    throw new NotFoundError("ORG_NOT_FOUND", "Organization not found");
  }
  if (org.status !== "ACTIVE") {
    throw new ForbiddenError("ORG_SUSPENDED", "Organization is suspended");
  }

  return org;
}
export async function lockOrgAndCheckSeats(
  tx: TxClient,
  organizationId: string,
  requestedEmployeeSeats: number,
) {
  const org = await lockActiveOrg(tx, organizationId);
  return checkSeats(tx, org, requestedEmployeeSeats);
}
export async function checkSeats(
  tx: TxClient,
  org: { id: string; max_employees: number },
  requestedEmployeeSeats: number,
) {
  const counts = await countConsumedEmployeeSeats(tx, org.id);
  if (
    requestedEmployeeSeats > 0 &&
    counts.consumedSeats + requestedEmployeeSeats > org.max_employees
  ) {
    throw new ForbiddenError(
      "SEAT_LIMIT_REACHED",
      `Organization employee seat limit reached (${counts.consumedSeats}/${org.max_employees})`,
      {
        maxEmployees: org.max_employees,
        consumedSeats: counts.consumedSeats,
        requestedSeats: requestedEmployeeSeats,
      },
    );
  }

  return {
    maxEmployees: org.max_employees,
    ...counts,
    remainingSeats: Math.max(0, org.max_employees - counts.consumedSeats),
  };
}

export async function getOrgSeatStats(
  tx: TxClient,
  organizationId: string,
  maxEmployees: number,
): Promise<SeatStats> {
  const counts = await countConsumedEmployeeSeats(tx, organizationId);
  return {
    maxEmployees,
    ...counts,
    remainingSeats: Math.max(0, maxEmployees - counts.consumedSeats),
  };
}
