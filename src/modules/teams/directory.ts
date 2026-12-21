import { z } from "zod";
import type { TxClient } from "../../infra/prisma.js";
import {
  ValidationError,
  NotFoundError,
} from "../../shared/errors/AppError.js";

const uuid = z.string().uuid().toLowerCase();
export const search = z.strictObject({
  q: z.string().trim().max(120).optional(),
  departmentId: uuid.optional(),
  teamId: uuid.optional(),
  managerId: uuid.optional(),
  active: z.literal("true").optional(),
  cursor: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const placement = z.strictObject({
  departmentId: uuid.nullable(),
  managerId: uuid.nullable(),
  teamIds: z.array(uuid).max(100),
});
const identity = { id: true, fullName: true, email: true } as const;
const named = { id: true, name: true } as const;

export async function members(
  tx: TxClient,
  organizationId: string,
  input: z.infer<typeof search>,
) {
  const { q, limit, cursor, departmentId, teamId, managerId } = input;
  const match = {
    contains: q?.replace(/[\\%_]/g, "\\$&"),
    mode: "insensitive" as const,
  };
  const rows = await tx.user.findMany({
    where: {
      organizationId,
      role: { not: "SUPER_ADMIN" },
      id: { gt: cursor },
      departmentId,
      managerId,
      ...(input.active ? { status: "ACTIVE" } : {}),
      ...(teamId ? { memberships: { some: { teamId } } } : {}),
      ...(q ? { OR: [{ fullName: match }, { email: match }] } : {}),
    },
    select: {
      ...identity,
      status: true,
      role: true,
      department: { select: named },
      manager: { select: identity },
      memberships: { select: { team: { select: named } } },
      _count: { select: { reports: true } },
    },
    orderBy: { id: "asc" },
    take: limit + 1,
  });
  const items = rows
    .slice(0, limit)
    .map(({ memberships, _count, ...row }) => ({
      ...row,
      teams: memberships.map((m) => m.team),
      reports: _count.reports,
    }));
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

export async function assign(
  tx: TxClient,
  organizationId: string,
  userId: string,
  input: z.infer<typeof placement>,
) {
  const { managerId, departmentId, teamIds } = input;
  const user = await tx.user.findFirst({
    where: { id: userId, organizationId, role: { not: "SUPER_ADMIN" } },
    select: { id: true, managerId: true },
  });
  if (!user) throw new NotFoundError("USER_NOT_FOUND", "Member not found.");
  if (managerId) {
    const manager = await tx.user.findFirst({
      where: {
        id: managerId,
        organizationId,
        role: { not: "SUPER_ADMIN" },
        ...(managerId !== user.managerId ? { status: "ACTIVE" as const } : {}),
      },
      select: { id: true },
    });
    if (!manager)
      throw new ValidationError(
        "Choose an active manager from this organization.",
      );
    // The organization lock serializes competing manager changes. UNION also terminates on corrupt cycles.
    const cycle = await tx.$queryRaw<Array<{ id: string }>>`
 WITH RECURSIVE chain AS (
 SELECT id,manager_id FROM "User" WHERE organization_id=${organizationId}::uuid AND id=${managerId}::uuid
 UNION
 SELECT u.id,u.manager_id FROM "User" u JOIN chain c ON c.manager_id=u.id WHERE u.organization_id=${organizationId}::uuid
 ) SELECT id FROM chain WHERE id=${userId}::uuid`;
    if (cycle.length)
      throw new ValidationError(
        "This assignment would create a reporting cycle.",
      );
  }
  if (
    departmentId &&
    !(await tx.department.findFirst({
      where: { id: departmentId, organizationId },
    }))
  )
    throw new ValidationError("Choose a department in this organization.");
  if (
    teamIds.length &&
    (!departmentId ||
      (await tx.team.count({
        where: { organizationId, departmentId, id: { in: teamIds } },
      })) !== teamIds.length)
  )
    throw new ValidationError(
      "Select distinct teams in the chosen department.",
    );
  await tx.teamMembership.deleteMany({ where: { organizationId, userId } });
  await tx.user.update({
    where: { id: userId },
    data: { managerId, departmentId },
  });
  if (departmentId && teamIds.length)
    await tx.teamMembership.createMany({
      data: teamIds.map((teamId) => ({
        organizationId,
        departmentId,
        teamId,
        userId,
      })),
    });
}

export async function mapInvitation(
  tx: TxClient,
  organizationId: string,
  id: string,
  row: Record<string, string>,
) {
  const department = row.department?.trim(),
    team = row.team?.trim();
  if (!department && !team) return;
  if (!department)
    throw new ValidationError("Include a department for the team.");
  const [match] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM "Department" WHERE organization_id=${organizationId}::uuid AND lower(name)=lower(${department})`;
  if (!match)
    throw new ValidationError(
      "Unknown department. Create it before importing.",
    );
  const [group] = team
    ? await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "Team" WHERE organization_id=${organizationId}::uuid AND department_id=${match.id}::uuid AND lower(name)=lower(${team})`
    : [];
  if (team && !group)
    throw new ValidationError("Team not found in this department.");
  await tx.invitation.update({
    where: { id, organizationId },
    data: { departmentId: match.id, teamId: group?.id ?? null },
  });
}

export async function applyInvitation(
  tx: TxClient,
  userId: string,
  invite: {
    organizationId: string;
    departmentId: string | null;
    teamId: string | null;
  },
) {
  const { organizationId, departmentId, teamId } = invite;
  if (!departmentId) return;
  await tx.user.update({
    where: { id: userId, organizationId },
    data: { departmentId },
  });
  if (teamId)
    await tx.teamMembership.create({
      data: { organizationId, departmentId, teamId, userId },
    });
}
