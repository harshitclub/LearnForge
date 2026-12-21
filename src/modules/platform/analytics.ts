import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { type TxClient } from "../../infra/prisma.js";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { admin, scope, scoped, audit, params } from "../experience/shared.js";

const filters = scope
  .extend({
    departmentId: z.uuid().optional(),
    teamId: z.uuid().optional(),
    courseId: z.uuid().optional(),
    mandatory: z.literal("true").optional(),
    overdue: z.literal("true").optional(),
    from: z.iso.datetime().optional(),
    until: z.iso.datetime().optional(),
  })
  .refine(
    (f) => !f.from || !f.until || Date.parse(f.from) < Date.parse(f.until),
    "Invalid assignment range",
  );
type Filters = z.infer<typeof filters>;
// One row per non-revoked enrollment. Membership is a filter, not a join that duplicates assignments.
function population(org: string, f: Filters) {
  return Prisma.sql`SELECT e.*,u.full_name,u.email,u.department_id,d.name AS department,c.title,cert.created_at AS awarded,
 (e.status='ACTIVE' AND e.due_at<now()) AS overdue
 FROM "CourseEnrollment" e JOIN "User" u ON u.id=e.user_id AND u.organization_id=e.organization_id
 JOIN "Course" c ON c.id=e.course_id
 LEFT JOIN "Department" d ON d.organization_id=e.organization_id AND d.id=u.department_id
 LEFT JOIN "Certificate" cert ON cert.user_id=e.user_id AND cert.organization_id=e.organization_id AND cert.course_version_id=e.course_version_id
 WHERE e.organization_id=${org}::uuid AND e.status<>'REVOKED'
 ${f.departmentId ? Prisma.sql`AND u.department_id=${f.departmentId}::uuid` : Prisma.empty}
 ${f.teamId ? Prisma.sql`AND EXISTS(SELECT 1 FROM "TeamMembership" m WHERE m.organization_id=e.organization_id AND m.team_id=${f.teamId}::uuid AND m.user_id=u.id)` : Prisma.empty}
 ${f.courseId ? Prisma.sql`AND e.course_id=${f.courseId}::uuid` : Prisma.empty}
 ${f.mandatory ? Prisma.sql`AND e.mandatory` : Prisma.empty}
 ${f.overdue ? Prisma.sql`AND e.status='ACTIVE' AND e.due_at<now()` : Prisma.empty}
 ${f.from ? Prisma.sql`AND e.assigned_at>=${f.from}::timestamptz` : Prisma.empty}
 ${f.until ? Prisma.sql`AND e.assigned_at<${f.until}::timestamptz` : Prisma.empty}`;
}
function details(org: string, f: Filters) {
  return Prisma.sql`WITH population AS (${population(org, f)})
 SELECT p.*,v.watched,v.finished,n.reminders FROM population p
 CROSS JOIN LATERAL (SELECT coalesce(sum(unique_watched_secs),0)::float8 AS watched,count(*) FILTER(WHERE is_completed)::int AS finished FROM "VideoProgress" WHERE organization_id=p.organization_id AND user_id=p.user_id AND course_version_id=p.course_version_id) v
 CROSS JOIN LATERAL (SELECT count(*)::int AS reminders FROM "Notification" WHERE organization_id=p.organization_id AND source_id=p.id AND kind IN ('DUE','OVERDUE','MANUAL')) n`;
}
async function summary(tx: TxClient, organizationId: string, f: Filters) {
  const groups =
    await tx.$queryRaw`WITH rows AS (${details(organizationId, f)}),
 buckets AS (
 SELECT 'All' AS kind,'All assignments' AS label,r.* FROM rows r
 UNION ALL SELECT 'Department',coalesce(r.department,'Unassigned'),r.* FROM rows r
 UNION ALL SELECT 'Team',r.department||' / '||t.name,r.* FROM rows r
 JOIN "TeamMembership" m ON m.user_id=r.user_id AND m.organization_id=r.organization_id
 JOIN "Team" t ON t.id=m.team_id AND t.organization_id=r.organization_id
 WHERE (${f.teamId ?? null}::uuid IS NULL OR t.id=${f.teamId ?? null}::uuid)
 )
 SELECT kind,label,count(*)::int AS assigned,count(DISTINCT user_id)::int AS learners,
 count(*) FILTER(WHERE status='COMPLETED')::int AS completed,
 count(*) FILTER(WHERE mandatory)::int AS required,count(*) FILTER(WHERE mandatory AND status='COMPLETED')::int AS compliant,
 count(*) FILTER(WHERE overdue)::int AS late,count(*) FILTER(WHERE mandatory AND overdue)::int AS "requiredLate",
 count(*) FILTER(WHERE mandatory AND status='COMPLETED' AND awarded>due_at)::int AS "completedLate",
 count(DISTINCT user_id) FILTER(WHERE watched>0)::int AS engaged,
 sum(watched)::float8 AS seconds,sum(finished)::int AS lessons,sum(reminders)::int AS reminders
 FROM buckets GROUP BY kind,label ORDER BY kind,label`;
  const trend =
    await tx.$queryRaw`WITH rows AS (${population(organizationId, f)}),
 events AS (SELECT assigned_at AS at_time,1 AS assigned,0 AS completed FROM rows UNION ALL
 SELECT awarded,0,1 FROM rows WHERE status='COMPLETED' AND awarded IS NOT NULL)
 SELECT to_char(at_time AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month,sum(assigned)::int AS assigned,sum(completed)::int AS completed FROM events GROUP BY 1 ORDER BY 1`;
  const departments = await tx.department.findMany({
    where: { organizationId },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      teams: { orderBy: { name: "asc" }, select: { id: true, name: true } },
    },
  });
  return { groups, trend, departments };
}

export function analyticsRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>(),
    preHandler = admin;
  r.get(
    "/reports/insights",
    { preHandler, schema: { querystring: filters } },
    (req) =>
      scoped(req.actor!, req.query, (tx, org) => summary(tx, org, req.query)),
  );
  r.post(
    "/reports/insights/remind",
    { preHandler, schema: { body: filters } },
    (req) =>
      scoped(req.actor!, req.body, async (tx, org) => {
        // The same assignment gets at most one manual inbox reminder per IST day across all admins.
        const count =
          await tx.$executeRaw`WITH targets AS (${population(org, req.body)})
 INSERT INTO "Notification"(id,organization_id,user_id,source_id,kind,generation,message)
 SELECT gen_random_uuid(),t.organization_id,t.user_id,t.id,'MANUAL',
 date_trunc('day',now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata','Training reminder · '||t.title
 FROM targets t JOIN "User" u ON u.id=t.user_id AND u.status='ACTIVE'
 JOIN "Organization" o ON o.id=t.organization_id AND o.status='ACTIVE'
 JOIN "OrganizationCourseAccess" a ON a.organization_id=o.id AND a.course_id=t.course_id AND (a.expires_at IS NULL OR a.expires_at>now())
 WHERE t.status='ACTIVE' ON CONFLICT DO NOTHING`;
        await tx.auditLog.create({
          data: {
            actorId: req.actor!.userId,
            organizationId: org,
            action: "TRAINING_REMINDERS_SENT",
            targetType: "Organization",
            targetId: org,
            metadata: { count },
          },
        });
        return { count };
      }),
  );
  r.post("/reports/exports", { preHandler, schema: { body: filters } }, (req) =>
    scoped(req.actor!, req.body, async (tx, organizationId) => {
      const actorId = req.actor!.userId;
      const job = await tx.reportExport.create({
        data: { organizationId, actorId, filters: req.body },
        select: { id: true },
      });
      await audit(
        tx,
        organizationId,
        actorId,
        "REPORT_EXPORT_REQUESTED",
        "ReportExport",
        job.id,
      );
      return job;
    }),
  );
  r.get(
    "/reports/exports",
    { preHandler, schema: { querystring: scope } },
    (req) =>
      scoped(req.actor!, req.query, (tx, organizationId) =>
        tx.reportExport.findMany({
          where: {
            organizationId,
            actorId: req.actor!.userId,
            createdAt: { gt: new Date(Date.now() - 86400000) },
          },
          select: { id: true, createdAt: true, status: true },
          orderBy: { createdAt: "desc" },
          take: 10,
        }),
      ),
  );
  r.get(
    "/reports/exports/:id",
    { preHandler, schema: { params, querystring: scope } },
    (req) =>
      scoped(req.actor!, req.query, async (tx, organizationId) => {
        const job = await tx.reportExport.findFirst({
          where: {
            organizationId,
            id: req.params.id,
            actorId: req.actor!.userId,
            createdAt: { gt: new Date(Date.now() - 86400000) },
          },
          select: { status: true, result: true },
        });
        if (!job) throw new NotFoundError();
        if (job.status !== "READY")
          throw new ConflictError("NOT_READY", "Export not ready.");
        return job;
      }),
  );
}

// A single transaction owns the claim and the result. Crashes release the lock for a future poll.
export async function processExport(db: PrismaClient) {
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls','true',true)`;
      await tx.reportExport.deleteMany({
        where: { createdAt: { lt: new Date(Date.now() - 86400000) } },
      });
      const [job] = await tx.$queryRaw<
        { id: string; org: string; filters: unknown }[]
      >`SELECT id,organization_id AS org,filters FROM "ReportExport" WHERE status='PENDING' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`;
      if (!job) return;
      await tx.$executeRaw`SAVEPOINT generate_report`;
      try {
        const rows = await tx.$queryRaw<
          { cells: (string | number | boolean | null)[] }[]
        >`WITH rows AS (${details(job.org, filters.parse(job.filters))})
 SELECT json_build_array(full_name,email,coalesce(department,''),title,status,mandatory,assigned_at,due_at,awarded,watched,finished,reminders) AS cells FROM rows ORDER BY email,title LIMIT 10001`;
        const result = rows.length > 10000 ? null : rows.map((r) => r.cells);
        await tx.reportExport.update({
          where: { id: job.id },
          data: result
            ? { result, status: "READY" }
            : { status: "NARROW_FILTERS" },
        });
      } catch {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT generate_report`;
        await tx.reportExport.update({
          where: { id: job.id },
          data: { status: "FAILED" },
        });
      }
    },
    { timeout: 30000 },
  );
}
