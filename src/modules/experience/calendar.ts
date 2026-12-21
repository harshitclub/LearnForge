import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "../../shared/errors/AppError.js";
import { authenticateAuthoritative } from "../../shared/plugins/auth.js";
import { lockActiveOrg } from "../organizations/seatAllocator.js";
import { admin, params, id, scope, scoped, audit } from "./shared.js";

// Calculate each local date separately so a weekly meeting keeps its wall time across DST.
export function occurrences(local: string, zone: string, count: number) {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone,
      dateStyle: "short",
      timeStyle: "short",
      hourCycle: "h23",
    });
  } catch {
    throw new ValidationError("Unknown time zone.");
  }
  const clock = (ms: number) =>
    Date.parse(fmt.format(new Date(ms)).replace(" ", "T") + "Z");
  return Array.from({ length: count }, (_, i) => {
    const wanted = Date.parse(local + "Z") + i * 7 * 86400000;
    let instant = wanted;
    for (let j = 0; j < 3; j++) instant += wanted - clock(instant);
    if (clock(instant) !== wanted)
      throw new ValidationError(
        "A session falls in a daylight-saving gap. Choose a different start time.",
      );
    return new Date(instant);
  });
}
const schedule = z.strictObject({
  title: z.string().trim().min(2).max(150),
  location: z.string().trim().min(1).max(300),
  capacity: z.number().int().min(1).max(5000),
  local: z.iso
    .datetime({ local: true, precision: -1 })
    .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/),
  zone: z.string().min(1).max(80),
  repeat: z.union([z.literal(1), z.literal(4), z.literal(8)]),
});
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("register") }),
  z.strictObject({ action: z.literal("withdraw") }),
  z.strictObject({ action: z.literal("cancel") }),
  z.strictObject({
    action: z.literal("attendance"),
    userId: id,
    attended: z.boolean(),
  }),
]);
export function calendarRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.get(
    "/calendar",
    { preHandler: [authenticateAuthoritative], schema: { querystring: scope } },
    (req) =>
      scoped(req.actor!, req.query, async (tx, organizationId) => {
        const { userId, role } = req.actor!,
          mine = role === "EMPLOYEE";
        const sessions = await tx.trainingSession.findMany({
          where: { organizationId },
          orderBy: { startsAt: "asc" },
          include: {
            event: { select: { title: true, location: true, capacity: true } },
            _count: { select: { registrations: true } },
            registrations: {
              where: mine ? { userId } : {},
              select: {
                userId: true,
                attended: true,
                user: { select: { fullName: true } },
              },
            },
          },
        });
        return sessions.map((s) => ({
          id: s.id,
          startsAt: s.startsAt,
          cancelled: s.cancelled,
          ...s.event,
          count: s._count.registrations,
          started: s.startsAt.getTime() <= Date.now(),
          people: s.registrations.map((m) => ({
            userId: m.userId,
            name: m.user.fullName,
            attended: m.attended,
          })),
        }));
      }),
  );
  r.post(
    "/calendar",
    { preHandler: admin, schema: { querystring: scope, body: schedule } },
    (req) =>
      scoped(req.actor!, req.query, async (tx, organizationId) => {
        const { title, location, capacity, local, zone, repeat } = req.body;
        const dates = occurrences(local, zone, repeat);
        if (dates[0]!.getTime() <= Date.now())
          throw new ValidationError("Choose a future start time.");
        await lockActiveOrg(tx, organizationId);
        const event = await tx.trainingEvent.create({
          data: { organizationId, title, location, capacity },
        });
        await tx.trainingSession.createMany({
          data: dates.map((startsAt) => ({
            organizationId,
            eventId: event.id,
            startsAt,
          })),
        });
        await audit(
          tx,
          organizationId,
          req.actor!.userId,
          "TRAINING_SCHEDULED",
          "TrainingEvent",
          event.id,
        );
        return { id: event.id };
      }),
  );
  r.patch(
    "/calendar/:id",
    {
      preHandler: [authenticateAuthoritative],
      schema: { querystring: scope, params, body: action },
    },
    (req) =>
      scoped(req.actor!, req.query, async (tx, organizationId) => {
        const { role, userId } = req.actor!,
          body = req.body,
          sessionId = req.params.id;
        const personal =
          body.action === "register" || body.action === "withdraw";
        if (personal !== (role === "EMPLOYEE")) throw new ForbiddenError();
        // All seat claims, withdrawals, attendance and cancellation serialize on this occurrence.
        const [row] = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "TrainingSession" WHERE id=${sessionId}::uuid AND organization_id=${organizationId}::uuid FOR UPDATE`;
        if (!row) throw new NotFoundError();
        const session = await tx.trainingSession.findUniqueOrThrow({
          where: row,
          include: { event: true },
        });
        if (session.cancelled)
          throw new ConflictError("CANCELLED", "Session cancelled.");
        const started = session.startsAt.getTime() <= Date.now();
        if (started !== (body.action === "attendance"))
          throw new ConflictError(
            "SESSION_TIME",
            started
              ? "This session has already started."
              : "Attendance opens at the start time.",
          );
        const key = { organizationId, userId, sessionId };
        if (body.action === "attendance") {
          const result = await tx.registration.updateMany({
            where: { organizationId, sessionId, userId: body.userId },
            data: { attended: body.attended },
          });
          if (!result.count)
            throw new NotFoundError(
              "NOT_REGISTERED",
              "Employee is not registered.",
            );
        } else if (body.action === "cancel") {
          await tx.trainingSession.update({
            where: row,
            data: { cancelled: true },
          });
          const registrations = await tx.registration.findMany({
            where: { organizationId, sessionId },
          });
          await tx.notification.createMany({
            data: registrations.map((m) => ({
              organizationId,
              userId: m.userId,
              kind: "CALENDAR",
              sourceId: m.id,
              generation: session.startsAt,
              message:
                "Session cancelled · " +
                session.event.title +
                " · " +
                session.startsAt.toLocaleString("en-IN", {
                  timeZone: "Asia/Kolkata",
                }) +
                " IST",
            })),
          });
        } else if (body.action === "withdraw") {
          await tx.registration.deleteMany({ where: key });
        } else if (!(await tx.registration.findFirst({ where: key }))) {
          if (
            (await tx.registration.count({
              where: { organizationId, sessionId },
            })) >= session.event.capacity
          )
            throw new ConflictError("FULL", "This session is full.");
          await tx.registration.create({ data: key });
        }
        await audit(
          tx,
          organizationId,
          userId,
          "SESSION_" + body.action.toUpperCase(),
          "TrainingSession",
          sessionId,
        );
        return row;
      }),
  );
}
