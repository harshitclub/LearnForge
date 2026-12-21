import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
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
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { lockActiveOrg } from "../organizations/seatAllocator.js";
import { assign, members, placement, search } from "./directory.js";

const base = "/organizations/:id";
const uuid = z.string().uuid().toLowerCase();
const params = z.strictObject({ id: uuid });
const target = params.extend({ targetId: uuid });
const named = z.strictObject({ name: z.string().trim().min(1).max(100) });
const preHandler = [
  authenticateAuthoritative,
  requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
];
const orderBy = { name: "asc" } as const;
const notFound = () =>
  new NotFoundError("GROUP_NOT_FOUND", "Department or team not found.");

async function mutate(
  actor: AuthenticatedActor,
  id: string,
  action: string,
  fn: (tx: TxClient) => Promise<string>,
) {
  const organizationId = resolveTenantContext(actor, id);
  return withTenantTx(organizationId, async (tx) => {
    await lockActiveOrg(tx, organizationId);
    const targetId = await fn(tx);
    await tx.auditLog.create({
      data: {
        organizationId,
        actorId: actor.userId,
        action,
        targetId,
        targetType: action.startsWith("DEPARTMENT_")
          ? "Department"
          : action.startsWith("TEAM_")
            ? "Team"
            : "User",
      },
    });
    return { id: targetId };
  });
}

export function teamRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get(
    base + "/structure",
    { preHandler, schema: { params } },
    async (req) => {
      const organizationId = resolveTenantContext(req.actor!, req.params.id);
      return withTenantTx(organizationId, async (tx) => ({
        departments: await tx.department.findMany({
          where: { organizationId },
          orderBy,
          select: {
            id: true,
            name: true,
            _count: { select: { users: true } },
            teams: {
              orderBy,
              select: {
                id: true,
                name: true,
                _count: { select: { memberships: true } },
              },
            },
          },
        }),
      }));
    },
  );
  r.get(
    base + "/members",
    { preHandler, schema: { params, querystring: search } },
    async (req) => {
      const org = resolveTenantContext(req.actor!, req.params.id);
      return withTenantTx(org, (tx) => members(tx, org, req.query));
    },
  );
  r.patch(
    base + "/members/:targetId",
    { preHandler, schema: { params: target, body: placement } },
    async (req) => {
      const { id, targetId } = req.params;
      return mutate(req.actor!, id, "MEMBERSHIP_UPDATED", async (tx) => {
        await assign(tx, id, targetId, req.body);
        return targetId;
      });
    },
  );
  for (const department of [true, false]) {
    const path = base + (department ? "/departments" : "/teams");
    const kind = department ? "DEPARTMENT" : "TEAM";
    r.post(
      path,
      {
        preHandler,
        schema: {
          params,
          body: department ? named : named.extend({ departmentId: uuid }),
        },
      },
      async (req) => {
        const organizationId = req.params.id;
        const { name } = req.body;
        return mutate(
          req.actor!,
          organizationId,
          kind + "_CREATED",
          async (tx) => {
            if (department) {
              const rows = await tx.department.createManyAndReturn({
                data: [{ organizationId, name }],
                skipDuplicates: true,
              });
              if (!rows.length)
                throw new ConflictError(
                  "DUPLICATE_NAME",
                  "Department name already exists.",
                );
              return rows[0]!.id;
            }
            const departmentId = z
              .string()
              .uuid()
              .parse(
                "departmentId" in req.body ? req.body.departmentId : undefined,
              );
            if (
              !(await tx.department.findFirst({
                where: { organizationId, id: departmentId },
              }))
            )
              throw notFound();
            const rows = await tx.team.createManyAndReturn({
              data: [{ organizationId, departmentId, name }],
              skipDuplicates: true,
            });
            if (!rows.length)
              throw new ConflictError(
                "DUPLICATE_NAME",
                "Team already exists in this department.",
              );
            return rows[0]!.id;
          },
        );
      },
    );
    r.patch(
      path + "/:targetId",
      { preHandler, schema: { params: target, body: named } },
      async (req) => {
        const { id: organizationId, targetId: id } = req.params;
        return mutate(
          req.actor!,
          organizationId,
          kind + "_RENAMED",
          async (tx) => {
            const where = { organizationId, id };
            const data = req.body;
            try {
              const result = department
                ? await tx.department.updateMany({ where, data })
                : await tx.team.updateMany({ where, data });
              if (!result.count) throw notFound();
            } catch (err) {
              if (err instanceof Error && "code" in err && err.code === "P2002")
                throw new ConflictError(
                  "DUPLICATE_NAME",
                  "Name already in use.",
                );
              throw err;
            }
            return id;
          },
        );
      },
    );
    r.delete(
      path + "/:targetId",
      { preHandler, schema: { params: target } },
      async (req) => {
        const { id: organizationId, targetId: id } = req.params;
        return mutate(
          req.actor!,
          organizationId,
          kind + "_DELETED",
          async (tx) => {
            const where = { organizationId, id };
            const scope = department
              ? { organizationId, departmentId: id }
              : { organizationId, teamId: id };
            const assigned = department
              ? (await tx.user.count({
                  where: { organizationId, departmentId: id },
                })) ||
                (await tx.team.count({
                  where: { organizationId, departmentId: id },
                }))
              : await tx.teamMembership.count({
                  where: { organizationId, teamId: id },
                });
            if (assigned)
              throw new ConflictError(
                "GROUP_IN_USE",
                "Move members and remove child teams first.",
              );
            if (
              await tx.invitation.findFirst({
                where: {
                  ...scope,
                  status: "PENDING",
                  expiresAt: { gt: new Date() },
                },
              })
            )
              throw new ConflictError(
                "PENDING_INVITES",
                "Resolve pending invitations first.",
              );
            await tx.invitation.updateMany({
              where: scope,
              data: department
                ? { departmentId: null, teamId: null }
                : { teamId: null },
            });
            const result = department
              ? await tx.department.deleteMany({ where })
              : await tx.team.deleteMany({ where });
            if (!result.count) throw notFound();
            return id;
          },
        );
      },
    );
  }
}
