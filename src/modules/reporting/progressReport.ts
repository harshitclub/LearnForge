import { z } from "zod";
import { withTenantTx } from "../../infra/prisma.js";
import { pageQuery } from "../../shared/pagination.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";

export const progressQuery = pageQuery
  .extend({
    organizationId: z.string().uuid().optional(),
    courseId: z.string().uuid().optional(),
    status: z.enum(["ACTIVE", "COMPLETED", "REVOKED"]).optional(),
    search: z.string().trim().max(160).optional(),
    from: z.iso.datetime().optional(),
    until: z.iso.datetime().optional(),
  })
  .refine(
    (q) => !q.from || !q.until || Date.parse(q.from) < Date.parse(q.until),
    "The start date must precede the exclusive end date",
  );

type ProgressRow = {
  id: string;
  learner: string;
  email: string;
  course: string;
  version: number;
  assignedAt: Date;
  status: string;
  watchedSeconds: number;
  lessons: number;
  finished: number;
  submitted: number;
  bestScore: number | null;
  certificate: string | null;
};

export function progressReport(
  actor: AuthenticatedActor,
  query: z.infer<typeof progressQuery>,
) {
  const org = resolveTenantContext(actor, query.organizationId);
  const {
    limit,
    cursor = null,
    courseId = null,
    status = null,
    search = "",
    from = null,
    until = null,
  } = query;
  return withTenantTx(org, async (tx) => {
    // Page enrollments first. Independent aggregates prevent a join of attempts
    // and lessons from multiplying scores or watched seconds.
    const rows = await tx.$queryRaw<ProgressRow[]>`
      WITH page AS (
        SELECT e.*, u.full_name, u.email
        FROM "CourseEnrollment" e
        JOIN "User" u ON u.id = e.user_id AND u.organization_id = e.organization_id
        WHERE e.organization_id = ${org}::uuid
          AND (${cursor}::uuid IS NULL OR e.id > ${cursor}::uuid)
          AND (${courseId}::uuid IS NULL OR e.course_id = ${courseId}::uuid)
          AND (${status}::text IS NULL OR e.status::text = ${status})
          AND (${from}::timestamptz IS NULL OR e.assigned_at >= ${from}::timestamptz)
          AND (${until}::timestamptz IS NULL OR e.assigned_at < ${until}::timestamptz)
          AND strpos(lower(u.full_name || ' ' || u.email), lower(${search})) > 0
        ORDER BY e.id LIMIT ${limit + 1}
      )
      SELECT p.id, p.full_name AS learner, p.email, c.title AS course,
        v.version_number AS version, p.assigned_at AS "assignedAt", p.status::text AS status,
        stats.lessons, stats.finished, stats.watched AS "watchedSeconds",
        scores.submitted, scores.best AS "bestScore", cert.status::text AS certificate
      FROM page p JOIN "Course" c ON c.id = p.course_id
      JOIN "CourseVersion" v ON v.id = p.course_version_id
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS lessons,
          (count(*) FILTER (WHERE vp.is_completed))::int AS finished,
          coalesce(sum(vp.unique_watched_secs), 0)::int AS watched
        FROM "CourseVersionVideo" cv
        LEFT JOIN "VideoProgress" vp ON vp.course_version_id = cv.course_version_id
          AND vp.video_id = cv.video_id AND vp.user_id = p.user_id
          AND vp.organization_id = p.organization_id
        WHERE cv.course_version_id = v.id
      ) stats
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS submitted, max(a.score_percent) AS best
        FROM "AssessmentAttempt" a
        JOIN "AssessmentVersion" av ON av.id = a.assessment_version_id
        WHERE av.course_version_id = v.id AND a.user_id = p.user_id
          AND a.organization_id = p.organization_id AND a.status = 'SUBMITTED'
      ) scores
      LEFT JOIN "Certificate" cert ON cert.course_version_id = v.id
        AND cert.organization_id = p.organization_id AND cert.user_id = p.user_id
      ORDER BY p.id
    `;
    return {
      items: rows.slice(0, limit),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  });
}
