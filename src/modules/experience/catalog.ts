import {activeLicense} from "../courses/license.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { withTenantTx } from "../../infra/prisma.js";
import { enrollInTx } from "../enrollments/enrollments.service.js";
import { available, employee, client, params, audit } from "./shared.js";
import { pageQuery } from "../../shared/pagination.js";
export function catalogRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get(
    "/learn/catalog",
    {
      preHandler: employee,
      schema: {
        querystring: pageQuery.extend({
          q: z.string().trim().max(100).optional(),
          saved: z.literal("true").optional(),
        }),
      },
    },
    (req) => {
      const { userId, organizationId } = req.actor!,
        { q, saved, cursor, limit } = req.query;
      return withTenantTx(organizationId, async (tx) => {
        const owner = { organizationId, userId };
        const courses = await tx.course.findMany({
          take: limit + 1,
          where: {
            id: { gt: cursor },
            status: "ACTIVE",
            title: { contains: q, mode: "insensitive" },
            accesses: { some: activeLicense(organizationId) },
            versions: { some: { status: "PUBLISHED" } },
            ...(saved
              ? { interests: { some: { ...owner, bookmarked: true } } }
              : {}),
          },
          orderBy: { id: "asc" },
          select: {
            id: true,
            title: true,
            description: true,
            interests: {
              where: owner,
              select: { bookmarked: true, request: true },
            },
          },
        });
        const rows = await tx.courseEnrollment.findMany({
          where: { ...owner, courseId: { in: courses.map((c) => c.id) } },
          select: { courseId: true, status: true },
        });
        return {
          items: courses
            .slice(0, limit)
            .map(({ interests, ...c }) => ({
              ...c,
              ...interests[0],
              status: rows.find((e) => e.courseId === c.id)?.status,
            })),
          nextCursor: courses.length > limit ? courses[limit - 1]!.id : null,
        };
      });
    },
  );
  r.post(
    "/learn/catalog/:id",
    {
      preHandler: employee,
      schema: {
        params,
        body: z.union([
          z.strictObject({ bookmarked: z.boolean() }),
          z.strictObject({ request: z.literal(true) }),
        ]),
      },
    },
    (req) => {
      const { organizationId, userId } = req.actor!,
        courseId = req.params.id,
        body = req.body;
      return withTenantTx(organizationId, async (tx) => {
        const key = { organizationId, userId, courseId };
        await available(tx, organizationId, courseId);
        if (
          "request" in body &&
          (await tx.courseEnrollment.findFirst({ where: key }))
        )
          throw new ConflictError(
            "EXISTING",
            "Contact your administrator about the existing enrollment.",
          );
        const data =
          "request" in body
            ? { request: "PENDING", requestedAt: new Date() }
            : { bookmarked: body.bookmarked };
        const row = await tx.courseInterest.upsert({
          where: { organizationId_userId_courseId: key },
          create: { ...key, ...data },
          update: data,
          select: { id: true },
        });
        if ("request" in body)
          await audit(
            tx,
            organizationId,
            userId,
            "CATALOG_REQUESTED",
            "CourseInterest",
            row.id,
          );
        return row;
      });
    },
  );
  r.get("/catalog/requests", { preHandler: client }, (req) => {
    const { organizationId } = req.actor!;
    return withTenantTx(organizationId, (tx) =>
      tx.courseInterest.findMany({
        where: { organizationId, request: "PENDING" },
        orderBy: { requestedAt: "asc" },
        select: {
          id: true,
          requestedAt: true,
          user: { select: { fullName: true, email: true } },
          course: { select: { title: true } },
        },
      }),
    );
  });
  r.patch(
    "/catalog/requests/:id",
    {
      preHandler: client,
      schema: { params, body: z.strictObject({ approve: z.boolean() }) },
    },
    (req) => {
      const actor = req.actor!,
        { organizationId } = actor,
        { approve } = req.body;
      return withTenantTx(organizationId, async (tx) => {
        const [item] = await tx.courseInterest.updateManyAndReturn({
          where: { organizationId, id: req.params.id, request: "PENDING" },
          data: { request: approve ? "APPROVED" : "DECLINED" },
        });
        if (!item)
          throw new NotFoundError(
            "REQUEST_CLOSED",
            "No pending request found.",
          );
        const { userId, courseId, id } = item;
        const course = await tx.course.findUniqueOrThrow({
          where: { id: courseId },
          select: { title: true },
        });
        if (approve) {
          await available(tx, organizationId, courseId);
          await enrollInTx(tx, actor, { userId, courseId }, organizationId);
        }
        await audit(
          tx,
          organizationId,
          actor.userId,
          approve ? "CATALOG_APPROVED" : "CATALOG_DECLINED",
          "CourseInterest",
          id,
        );
        await tx.notification.create({
          data: {
            organizationId,
            userId,
            sourceId: id,
            generation: item.requestedAt!,
            kind: "CATALOG",
            message: (approve ? "Approved · " : "Declined · ") + course.title,
          },
        });
        return { id };
      });
    },
  );
}
