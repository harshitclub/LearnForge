import {activeLicense} from "../courses/license.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import { authenticateAuthoritative } from "../../shared/plugins/auth.js";
import { withTenantTx } from "../../infra/prisma.js";
import {
  enrollInTx,
  requireLicense,
} from "../enrollments/enrollments.service.js";
import { lockActiveOrg } from "../organizations/seatAllocator.js";
import {
  employee,
  admin,
  params,
  id,
  scope,
  scoped,
  available,
  audit,
} from "./shared.js";
const distinct = (ids: string[]) => new Set(ids).size === ids.length;
const body = z.strictObject({
  title: z.string().trim().min(2).max(150),
  courses: z.array(id).min(1).max(30).refine(distinct),
  users: z.array(id).min(1).max(200).refine(distinct),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
});
export function pathRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.post(
    "/paths",
    { preHandler: admin, schema: { querystring: scope, body } },
    (req) =>
      scoped(req.actor!, req.query, async (tx, organizationId) => {
        const { title, courses, users } = req.body,
          dueAt = req.body.dueAt ? new Date(req.body.dueAt) : null;
        if (dueAt && dueAt.getTime() <= Date.now())
          throw new ValidationError("Choose a future deadline.");
        await lockActiveOrg(tx, organizationId);
        if (
          (await tx.user.count({
            where: {
              id: { in: users },
              organizationId,
              status: "ACTIVE",
              role: "EMPLOYEE",
            },
          })) !== users.length
        )
          throw new ValidationError(
            "Select active employees in this workspace.",
          );
        for (const c of [...courses].sort())
          await available(tx, organizationId, c);
        if (
          await tx.courseEnrollment.findFirst({
            where: {
              organizationId,
              userId: { in: users },
              courseId: { in: courses },
              status: "REVOKED",
            },
          })
        )
          throw new ConflictError(
            "REVOKED",
            "Reactivate revoked enrollments before assigning this path.",
          );
        const path = await tx.learningPath.create({
          data: { organizationId, title, dueAt },
        });
        const pathId = path.id;
        await tx.pathStep.createMany({
          data: courses.map((courseId, position) => ({
            organizationId,
            pathId,
            courseId,
            position,
          })),
        });
        const members = await tx.pathMember.createManyAndReturn({
          data: users.map((userId) => ({ organizationId, pathId, userId })),
        });
        await tx.notification.createMany({
          data: members.map((m) => ({
            organizationId,
            userId: m.userId,
            sourceId: m.id,
            kind: "PATH",
            generation: path.createdAt,
            message: "Learning path assigned · " + title,
          })),
        });
        await audit(
          tx,
          organizationId,
          req.actor!.userId,
          "PATH_ASSIGNED",
          "LearningPath",
          pathId,
        );
        return { id: pathId };
      }),
  );
  r.get(
    "/paths",
    { preHandler: [authenticateAuthoritative], schema: { querystring: scope } },
    (req) =>
      scoped(req.actor!, req.query, async (tx, organizationId) => {
        const { role, userId } = req.actor!,
          learner = role === "EMPLOYEE";
        const member = { organizationId, ...(learner ? { userId } : {}) };
        const paths = await tx.learningPath.findMany({
          where: { organizationId, members: { some: member } },
          orderBy: { createdAt: "desc" },
          include: {
            steps: {
              orderBy: { position: "asc" },
              select: {
                courseId: true,
                course: {
                  select: {
                    title: true,
                    status: true,
                    accesses: {
                      where: activeLicense(organizationId),
                      select: { id: true },
                    },
                  },
                },
              },
            },
            members: {
              where: member,
              select: { userId: true, user: { select: { fullName: true } } },
            },
          },
        });
        const rows = await tx.courseEnrollment.findMany({
          where: {
            ...member,
            courseId: {
              in: [
                ...new Set(
                  paths.flatMap((p) => p.steps.map((s) => s.courseId)),
                ),
              ],
            },
          },
          select: { userId: true, courseId: true, status: true },
        });
        const states = new Map(
          rows.map((e) => [e.userId + e.courseId, e.status]),
        );
        return paths.map((p) => ({
          id: p.id,
          title: p.title,
          dueAt: p.dueAt,
          members: p.members.map((m) => {
            let unlocked = true;
            const steps = p.steps.map(({ courseId, course }) => {
              const status = states.get(m.userId + courseId);
              const state = !unlocked
                ? "LOCKED"
                : !course.accesses.length ||
                    status === "REVOKED" ||
                    (!status && course.status !== "ACTIVE")
                  ? "UNAVAILABLE"
                  : (status ?? "READY");
              unlocked = state === "COMPLETED";
              return { courseId, title: course.title, state };
            });
            return { name: m.user.fullName, steps };
          }),
        }));
      }),
  );
  r.post(
    "/paths/:id/start",
    {
      preHandler: employee,
      schema: { params, body: z.strictObject({ courseId: id }) },
    },
    (req) => {
      const actor = req.actor!,
        { organizationId, userId } = actor,
        { courseId } = req.body;
      return withTenantTx(organizationId, async (tx) => {
        const path = await tx.learningPath.findFirst({
          where: {
            organizationId,
            id: req.params.id,
            members: { some: { organizationId, userId } },
          },
          include: { steps: { orderBy: { position: "asc" } } },
        });
        const step = path?.steps.find((s) => s.courseId === courseId);
        if (!path || !step)
          throw new NotFoundError("NO_STEP", "Path step not found.");
        for (const prior of path.steps.slice(0, step.position)) {
          await requireLicense(tx, organizationId, prior.courseId);
          const rows = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM "CourseEnrollment" WHERE organization_id=${organizationId}::uuid AND user_id=${userId}::uuid AND course_id=${prior.courseId}::uuid AND status='COMPLETED' FOR SHARE`;
          if (!rows.length)
            throw new ConflictError(
              "LOCKED",
              "Complete the earlier courses first.",
            );
        }
        await available(tx, organizationId, courseId);
        const row = await enrollInTx(
          tx,
          actor,
          { courseId, userId, dueAt: path.dueAt },
          organizationId,
        );
        return { id: row.id };
      });
    },
  );
}
