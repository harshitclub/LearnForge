import {activeLicense} from "../courses/license.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { TxClient } from "../../infra/prisma.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";

export async function announceAssignments(
  tx: TxClient,
  rows: {
    id: string;
    organizationId: string;
    userId: string;
    courseId: string;
    assignedAt: Date;
  }[],
) {
  if (!rows.length) return;
  // Single and batch assignment each pass enrollments for one course.
  const { title } = await tx.course.findUniqueOrThrow({
    where: { id: rows[0]!.courseId },
    select: { title: true },
  });
  await tx.notification.createMany({
    skipDuplicates: true,
    data: rows.map(({ id, organizationId, userId, assignedAt }) => ({
      organizationId,
      userId,
      sourceId: id,
      generation: assignedAt,
      kind: "ASSIGNED",
      message: "New assignment · " + title,
    })),
  });
}

const ist = new Intl.DateTimeFormat("en-IN", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Kolkata",
});
type Candidate = {
  id: string;
  organizationId: string;
  userId: string;
  title: string;
  due: Date;
  kind: string;
  email: boolean;
};
export async function scheduleReminders(db: PrismaClient, now = new Date()) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls','true',true)`;
    // Lock only matching work. A changed deadline starts a new reminder cycle.
    const rows = await tx.$queryRaw<Candidate[]>`
 SELECT e.id,e.organization_id AS "organizationId",e.user_id AS "userId",c.title,e.due_at AS due,
 (o.training_alerts AND u.training_announcements) AS email,k.kind
 FROM "CourseEnrollment" e
 JOIN "User" u ON u.id=e.user_id AND u.organization_id=e.organization_id
 JOIN "Organization" o ON o.id=e.organization_id
 JOIN "OrganizationCourseAccess" a ON (a.expires_at IS NULL OR a.expires_at>now()) AND a.organization_id=o.id AND a.course_id=e.course_id
 JOIN "Course" c ON c.id=e.course_id
 CROSS JOIN LATERAL (SELECT CASE WHEN e.due_at<=${now} THEN 'OVERDUE' ELSE 'DUE' END AS kind) k
 WHERE e.status='ACTIVE' AND e.due_at<=${new Date(now.getTime() + 86400000)}
 AND o.status='ACTIVE' AND u.status='ACTIVE' AND u.role='EMPLOYEE'
 AND NOT EXISTS(SELECT 1 FROM "Notification" n WHERE n.source_id=e.id AND n.kind=k.kind AND n.generation=e.due_at::timestamptz(3))
 ORDER BY e.due_at,e.id LIMIT 50 FOR UPDATE OF e SKIP LOCKED`;
    if (!rows.length) return 0;
    const created = await tx.notification.createManyAndReturn({
      skipDuplicates: true,
      data: rows.map((r) => ({
        organizationId: r.organizationId,
        userId: r.userId,
        sourceId: r.id,
        generation: r.due,
        kind: r.kind,
        message:
          (r.kind === "DUE" ? "Due soon" : "Overdue") +
          " · " +
          r.title +
          " · " +
          ist.format(r.due) +
          " IST",
      })),
    });
    const eligible = new Set(rows.filter((r) => r.email).map((r) => r.id));
    for (const n of created)
      if (eligible.has(n.sourceId))
        await writeOutboxEvent(tx, {
          organizationId: n.organizationId,
          eventType: "SEND_REMINDER_EMAIL",
          payload: { notificationId: n.id },
        });
    return created.length;
  });
}

// Never trust the state at enqueue time. Recheck the live assignment on every retry.
export async function reminderRecipient(
  tx: TxClient,
  organizationId: string,
  notificationId: string,
) {
  const n = await tx.notification.findFirst({
    where: {
      id: notificationId,
      organizationId,
      kind: { in: ["DUE", "OVERDUE"] },
    },
  });
  if (!n) return;
  const now = Date.now(),
    due = n.generation.getTime();
  if (n.kind === "DUE" ? due <= now || due > now + 86400000 : due > now) return;
  const e = await tx.courseEnrollment.findFirst({
    where: {
      organizationId,
      id: n.sourceId,
      userId: n.userId,
      status: "ACTIVE",
      dueAt: n.generation,
      organization: { status: "ACTIVE", trainingAlerts: true },
      user: { status: "ACTIVE", role: "EMPLOYEE", trainingAnnouncements: true },
      courseVersion: { course: { accesses: { some: activeLicense(organizationId) } } },
    },
    select: { user: { select: { email: true } }, courseId: true },
  });
  if (e)
    return { email: e.user.email, message: n.message, courseId: e.courseId };
}
