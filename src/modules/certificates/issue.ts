import { randomUUID } from "node:crypto";
import type { TxClient } from "../../infra/prisma.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";

export async function issueCertificate(
  tx: TxClient,
  info: {
    organizationId: string;
    userId: string;
    courseId: string;
    courseVersionId: string;
    title: string;
  },
  assessment?: { attemptId: string; scorePercent: number },
) {
  const { organizationId, userId, courseId, courseVersionId, title } = info;
  const existing = await tx.certificate.findUnique({
    where: { userId_courseVersionId: { userId, courseVersionId } },
  });
  if (existing) return existing;
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId, organizationId },
    select: { fullName: true, organization: { select: { name: true } } },
  });
  const raw = randomUUID().replace(/-/g, "").toUpperCase();
  const cert = await tx.certificate.create({
    data: {
      organizationId,
      userId,
      courseId,
      courseVersionId,
      attemptId: assessment?.attemptId ?? null,
      verificationCode:
        "LF-" +
        raw.slice(0, 4) +
        "-" +
        raw.slice(4, 8) +
        "-" +
        raw.slice(8, 12),
      snapshot: {
        recipientName: user.fullName,
        organizationName: user.organization.name,
        courseTitle: title,
        issuedDate: new Date().toISOString(),
        scorePercent: assessment?.scorePercent ?? null,
      },
    },
  });
  await writeOutboxEvent(tx, {
    organizationId,
    eventType: "GENERATE_CERTIFICATE_PDF",
    payload: { organizationId, certificateId: cert.id },
  });
  return cert;
}

// Serialize concurrent final lessons before counting durable progress in a fresh statement.
export async function completePlaylist(
  tx: TxClient,
  info: { organizationId: string; userId: string; courseVersionId: string },
) {
  const { organizationId, userId, courseVersionId } = info;
  const [enrollment] = await tx.$queryRaw<
    { id: string; courseId: string; title: string }[]
  >`
 SELECT e.id,e.course_id AS "courseId",c.title FROM "CourseEnrollment" e
 JOIN "Course" c ON c.id=e.course_id
 JOIN "OrganizationCourseAccess" a ON (a.expires_at IS NULL OR a.expires_at>now()) AND a.organization_id=e.organization_id AND a.course_id=e.course_id
 JOIN "User" u ON u.id=e.user_id JOIN "Organization" o ON o.id=e.organization_id
 WHERE e.organization_id=${organizationId}::uuid AND e.user_id=${userId}::uuid AND e.course_version_id=${courseVersionId}::uuid
 AND e.status='ACTIVE' AND u.status='ACTIVE' AND o.status='ACTIVE'
 AND NOT EXISTS(SELECT 1 FROM "AssessmentVersion" av WHERE av.course_version_id=e.course_version_id AND av.status='PUBLISHED')
 FOR UPDATE OF e FOR SHARE OF a`;
  if (!enrollment) return;
  const links = await tx.courseVersionVideo.findMany({
    where: { courseVersionId },
    select: { videoId: true },
  });
  if (
    !links.length ||
    (await tx.videoProgress.count({
      where: {
        organizationId,
        userId,
        courseVersionId,
        isCompleted: true,
        videoId: { in: links.map((l) => l.videoId) },
      },
    })) !== links.length
  )
    return;
  const cert = await issueCertificate(tx, {
    organizationId,
    userId,
    courseVersionId,
    courseId: enrollment.courseId,
    title: enrollment.title,
  });
  await tx.courseEnrollment.update({
    where: { id: enrollment.id },
    data: { status: "COMPLETED", videoCompletedAt: new Date() },
  });
  await tx.auditLog.create({
    data: {
      organizationId,
      actorId: userId,
      action: "PLAYLIST_COMPLETED",
      targetType: "CourseEnrollment",
      targetId: enrollment.id,
      metadata: { certificateId: cert.id },
    },
  });
}
