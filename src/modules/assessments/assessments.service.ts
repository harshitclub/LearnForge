import { distinctAnswers } from "./assessments.schemas.js";
import { lockDraft } from "../courses/draft.js";
import { requireLicense } from "../enrollments/enrollments.service.js";
import { issueCertificate } from "../certificates/issue.js";
import { withSuperAdminBypassTx, withTenantTx } from "../../infra/prisma.js";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/AppError.js";

import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";

export async function upsertDraftAssessment(
  actor: AuthenticatedActor,
  courseId: string,
  courseVersionId: string,
  input: {
    passingScorePercent: number;
    maxAttempts: number;
    timeLimitMinutes: number;
    questions: Array<{
      orderIndex: number;
      prompt: string;
      points?: number;
      explanation?: string;
      options: Array<{ label: string; isCorrect: boolean }>;
    }>;
  },
) {
  for (const q of input.questions) {
    if (!distinctAnswers(q.options))
      throw new AppError(
        400,
        "DUPLICATE_OPTIONS",
        `Question ${q.orderIndex} must have distinct answer choices.`,
      );
    const correctCount = q.options.filter((o) => o.isCorrect).length;
    if (correctCount !== 1) {
      throw new AppError(
        400,
        "INVALID_QUESTION_OPTIONS",
        `Question ${q.orderIndex} must have exactly 1 correct option`,
      );
    }
  }

  return withSuperAdminBypassTx(async (tx) => {
    await lockDraft(tx, courseId, courseVersionId);
    const cv = await tx.courseVersion.findFirst({
      where: { id: courseVersionId, courseId },
      include: { assessmentVer: true },
    });
    if (!cv) {
      throw new NotFoundError(
        "COURSE_VERSION_NOT_FOUND",
        "Course version not found",
      );
    }
    if (cv.assessmentVer?.status === "PUBLISHED") {
      throw new ConflictError(
        "ASSESSMENT_IMMUTABLE",
        "Published assessment versions cannot be modified",
      );
    }

    const assessment = await tx.assessment.upsert({
      where: { courseId },
      create: { courseId },
      update: {},
    });

    if (cv.assessmentVer) {
      await tx.question.deleteMany({
        where: { assessmentVersionId: cv.assessmentVer.id },
      });
      await tx.assessmentVersion.delete({
        where: { id: cv.assessmentVer.id },
      });
    }

    const latestVer = await tx.assessmentVersion.findFirst({
      where: { assessmentId: assessment.id },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });

    const av = await tx.assessmentVersion.create({
      data: {
        assessmentId: assessment.id,
        courseVersionId,
        versionNumber: (latestVer?.versionNumber ?? 0) + 1,
        passingScorePercent: input.passingScorePercent,
        maxAttempts: input.maxAttempts,
        timeLimitMinutes: input.timeLimitMinutes,
        status: "DRAFT",
        questions: {
          create: input.questions.map((q) => ({
            orderIndex: q.orderIndex,
            prompt: q.prompt,
            points: q.points ?? 1,
            explanation: q.explanation ?? "",
            options: {
              create: q.options.map((o) => ({
                label: o.label,
                isCorrect: o.isCorrect,
              })),
            },
          })),
        },
      },
      include: { questions: { include: { options: true } } },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "ASSESSMENT_VERSION_SAVED",
        targetType: "AssessmentVersion",
        targetId: av.id,
        metadata: {
          courseId,
          courseVersionId,
          questionCount: av.questions.length,
        },
      },
    });

    return {
      id: av.id,
      assessmentId: av.assessmentId,
      courseVersionId: av.courseVersionId,
      versionNumber: av.versionNumber,
      passingScorePercent: av.passingScorePercent,
      maxAttempts: av.maxAttempts,
      timeLimitMinutes: av.timeLimitMinutes,
      status: av.status,
      questionCount: av.questions.length,
    };
  });
}

export async function publishAssessmentVersion(
  actor: AuthenticatedActor,
  courseId: string,
  courseVersionId: string,
) {
  return withSuperAdminBypassTx(async (tx) => {
    await lockDraft(tx, courseId, courseVersionId);
    const av = await tx.assessmentVersion.findFirst({
      where: { courseVersionId, assessment: { courseId } },
      include: {
        questions: { select: { options: { select: { label: true } } } },
      },
    });
    if (!av) {
      throw new NotFoundError(
        "ASSESSMENT_NOT_FOUND",
        "Assessment version not found",
      );
    }
    if (av.status === "PUBLISHED") {
      throw new ConflictError(
        "ASSESSMENT_ALREADY_PUBLISHED",
        "Already published",
      );
    }
    if (av.questions.some((q) => !distinctAnswers(q.options)))
      throw new AppError(
        400,
        "DUPLICATE_OPTIONS",
        "Use distinct answer choices before publishing.",
      );
    if (av.questions.length === 0) {
      throw new AppError(
        400,
        "ASSESSMENT_EMPTY",
        "Assessment has no questions",
      );
    }

    const updated = await tx.assessmentVersion.update({
      where: { id: av.id },
      data: { status: "PUBLISHED" },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "ASSESSMENT_VERSION_PUBLISHED",
        targetType: "AssessmentVersion",
        targetId: updated.id,
        metadata: { courseId, courseVersionId },
      },
    });

    return {
      id: updated.id,
      status: updated.status,
      versionNumber: updated.versionNumber,
    };
  });
}

// Read-only recovery after a refresh or a lost start/submit response.
// Select public question fields explicitly. Never serialize gradingSnapshot.
export function learnerAssessment(
  actor: AuthenticatedActor,
  target: { courseId: string } | { attemptId: string },
) {
  const { organizationId, userId } = actor;
  return withTenantTx(organizationId, async (tx) => {
    const requested = "attemptId" in target;
    const enrollment = await tx.courseEnrollment.findFirst({
      where: {
        organizationId,
        userId,
        status: { in: ["ACTIVE", "COMPLETED"] },
        ...(requested
          ? {
              courseVersion: {
                assessmentVer: {
                  attempts: {
                    some: { id: target.attemptId, userId, organizationId },
                  },
                },
              },
            }
          : { courseId: target.courseId }),
      },
      select: {
        courseId: true,
        status: true,
        courseVersion: {
          select: {
            course: { select: { title: true } },
            assessmentVer: {
              select: {
                id: true,
                status: true,
                maxAttempts: true,
                timeLimitMinutes: true,
                passingScorePercent: true,
                _count: { select: { questions: true } },
                attempts: {
                  where: { organizationId, userId },
                  orderBy: { startedAt: "desc" },
                  select: {
                    id: true,
                    status: true,
                    expiresAt: true,
                    scorePercent: true,
                    passed: true,
                    certificate: { select: { id: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const version = enrollment?.courseVersion.assessmentVer;
    if (!enrollment || version?.status !== "PUBLISHED")
      throw new NotFoundError(
        "ASSESSMENT_UNAVAILABLE",
        "Assessment unavailable",
      );
    await requireLicense(tx, organizationId, enrollment.courseId);
    const now = new Date();
    const attempts = version.attempts.map((a) => ({
      ...a,
      status:
        a.status === "IN_PROGRESS" && a.expiresAt <= now ? "EXPIRED" : a.status,
    }));
    const current = requested
      ? attempts.find((a) => a.id === target.attemptId)
      : undefined;
    const questions =
      current?.status === "IN_PROGRESS"
        ? await tx.question.findMany({
            where: { assessmentVersionId: version.id },
            orderBy: { orderIndex: "asc" },
            select: {
              id: true,
              prompt: true,
              points: true,
              options: {
                select: { id: true, label: true },
                orderBy: { id: "asc" },
              },
            },
          })
        : [];
    return {
      courseId: enrollment.courseId,
      title: enrollment.courseVersion.course.title,
      completed: enrollment.status === "COMPLETED",
      serverTime: now.toISOString(),
      timeLimitMinutes: version.timeLimitMinutes,
      maxAttempts: version.maxAttempts,
      passingScorePercent: version.passingScorePercent,
      questionCount: version._count.questions,
      attempts,
      questions,
    };
  });
}

export async function startAssessmentAttempt(
  actor: AuthenticatedActor,
  courseId: string,
) {
  const now = new Date();

  return withTenantTx(actor.organizationId, async (tx) => {
    await requireLicense(tx, actor.organizationId, courseId);
    // Serialize concurrent attempt creation by locking CourseEnrollment FOR UPDATE
    const locked = await tx.$queryRaw<
      Array<{ id: string; status: string; course_version_id: string }>
    >`
      SELECT id, status, course_version_id
      FROM "CourseEnrollment"
      WHERE organization_id = ${actor.organizationId}::uuid
        AND user_id = ${actor.userId}::uuid
        AND course_id = ${courseId}::uuid
      FOR UPDATE
    `;

    const enrollment = locked[0];
    if (!enrollment || enrollment.status !== "ACTIVE") {
      throw new ForbiddenError(
        "ENROLLMENT_NOT_ACTIVE",
        "Active course enrollment is required to start assessment",
      );
    }

    // Verify all required playlist videos reached 90% completion in durable PostgreSQL
    const requiredVideos = await tx.courseVersionVideo.findMany({
      where: {
        courseVersionId: enrollment.course_version_id,
        isRequired: true,
      },
      select: { videoId: true },
    });

    if (requiredVideos.length > 0) {
      const completedCount = await tx.videoProgress.count({
        where: {
          organizationId: actor.organizationId,
          userId: actor.userId,
          courseVersionId: enrollment.course_version_id,
          videoId: { in: requiredVideos.map((v) => v.videoId) },
          isCompleted: true,
        },
      });
      if (completedCount < requiredVideos.length) {
        throw new ForbiddenError(
          "PLAYLIST_INCOMPLETE",
          "All required course videos must reach 90% completion before starting the assessment",
        );
      }
    }

    const av = await tx.assessmentVersion.findFirst({
      where: {
        courseVersionId: enrollment.course_version_id,
        status: "PUBLISHED",
      },
      include: {
        questions: {
          orderBy: { orderIndex: "asc" },
          include: {
            options: { select: { id: true, label: true } },
          },
        },
      },
    });

    if (!av) {
      throw new NotFoundError(
        "ASSESSMENT_NOT_PUBLISHED",
        "No published assessment is available for this course version",
      );
    }

    // Expire overdue IN_PROGRESS attempts before checking active/total attempts
    await tx.assessmentAttempt.updateMany({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        assessmentId: av.assessmentId,
        status: "IN_PROGRESS",
        expiresAt: { lte: now },
      },
      data: { status: "EXPIRED" },
    });

    const activeAttempt = await tx.assessmentAttempt.findFirst({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        assessmentId: av.assessmentId,
        status: "IN_PROGRESS",
      },
      select: { id: true },
    });
    if (activeAttempt) {
      throw new ConflictError(
        "ATTEMPT_ALREADY_IN_PROGRESS",
        "An active assessment attempt is already in progress",
      );
    }

    const usedAttempts = await tx.assessmentAttempt.count({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        assessmentId: av.assessmentId,
      },
    });

    if (usedAttempts >= av.maxAttempts) {
      throw new ForbiddenError(
        "MAX_ATTEMPTS_EXCEEDED",
        `Maximum of ${av.maxAttempts} attempts reached`,
      );
    }

    const expiresAt = new Date(now.getTime() + av.timeLimitMinutes * 60_000);
    const attempt = await tx.assessmentAttempt.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        assessmentId: av.assessmentId,
        assessmentVersionId: av.id,
        status: "IN_PROGRESS",
        expiresAt,
      },
    });

    return {
      attemptId: attempt.id,
      assessmentVersionId: av.id,
      timeLimitMinutes: av.timeLimitMinutes,
      passingScorePercent: av.passingScorePercent,
      remainingAttemptsAfterThis: av.maxAttempts - (usedAttempts + 1),
      expiresAt: expiresAt.toISOString(),
      questions: av.questions.map((q) => ({
        id: q.id,
        orderIndex: q.orderIndex,
        prompt: q.prompt,
        points: q.points,
        options: q.options,
      })),
    };
  });
}

export async function submitAssessmentAttempt(
  actor: AuthenticatedActor,
  attemptId: string,
  answers: Array<{ questionId: string; optionId: string }>,
) {
  const now = new Date();

  const result = await withTenantTx(actor.organizationId, async (tx) => {
    // Match start's lock order so expiring an old attempt cannot deadlock with submit.
    const current = await tx.assessmentAttempt.findFirst({
      where: { id: attemptId, userId: actor.userId },
      select: { assessmentVersion: { select: { courseVersionId: true } } },
    });
    if (!current)
      throw new NotFoundError(
        "ATTEMPT_NOT_FOUND",
        "Assessment attempt not found",
      );
    const [enrollment] = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM "CourseEnrollment" WHERE organization_id=${actor.organizationId}::uuid AND user_id=${actor.userId}::uuid AND course_version_id=${current.assessmentVersion.courseVersionId}::uuid AND status='ACTIVE' FOR UPDATE`;
    // Lock attempt row FOR UPDATE to prevent duplicate simultaneous submissions
    const lockedAttempt = await tx.$queryRaw<
      Array<{
        id: string;
        user_id: string;
        organization_id: string;
        assessment_version_id: string;
        status: string;
        expires_at: Date;
      }>
    >`
      SELECT id, user_id, organization_id, assessment_version_id, status, expires_at
      FROM "AssessmentAttempt"
      WHERE id = ${attemptId}::uuid
        AND organization_id = ${actor.organizationId}::uuid
      FOR UPDATE
    `;

    const attempt = lockedAttempt[0];
    if (!attempt || attempt.user_id !== actor.userId) {
      throw new NotFoundError(
        "ATTEMPT_NOT_FOUND",
        "Assessment attempt not found",
      );
    }

    if (attempt.status !== "IN_PROGRESS") {
      throw new ConflictError(
        "ATTEMPT_ALREADY_FINALIZED",
        `Attempt is already ${attempt.status}`,
      );
    }

    if (attempt.expires_at <= now) {
      await tx.assessmentAttempt.update({
        where: { id: attempt.id },
        data: { status: "EXPIRED" },
      });
      return { expired: true as const };
    }

    const av = await tx.assessmentVersion.findUniqueOrThrow({
      where: { id: attempt.assessment_version_id },
      include: {
        assessment: {
          include: { course: { select: { id: true, title: true } } },
        },
        questions: {
          orderBy: { orderIndex: "asc" },
          include: { options: true },
        },
      },
    });

    await requireLicense(tx, actor.organizationId, av.assessment.courseId);

    if (!enrollment) {
      throw new ForbiddenError(
        "ENROLLMENT_NOT_ACTIVE",
        "Course enrollment is no longer active",
      );
    }

    const answerMap = new Map(answers.map((a) => [a.questionId, a.optionId]));
    if (
      answerMap.size !== answers.length ||
      answers.some(
        (a) =>
          !av.questions
            .find((q) => q.id === a.questionId)
            ?.options.some((o) => o.id === a.optionId),
      )
    )
      throw new AppError(
        400,
        "INVALID_ANSWERS",
        "Use one valid option per question",
      );
    let correctCount = 0,
      earnedPoints = 0,
      totalPoints = 0;

    const breakdown = av.questions.map((q) => {
      const selectedOptionId = answerMap.get(q.id) ?? null;
      const correctOption = q.options.find((o) => o.isCorrect);
      const isCorrect = Boolean(
        selectedOptionId &&
        correctOption &&
        selectedOptionId === correctOption.id,
      );
      totalPoints += q.points;
      if (isCorrect) {
        correctCount++;
        earnedPoints += q.points;
      }
      return {
        questionId: q.id,
        selectedOptionId,
        points: q.points,
        correctOptionId: correctOption?.id ?? null,
        isCorrect,
      };
    });

    const scorePercent = Math.round(
      (earnedPoints / Math.max(1, totalPoints)) * 100,
    );
    const passed =
      av.questions.length > 0 &&
      earnedPoints * 100 >= av.passingScorePercent * totalPoints;

    await tx.assessmentAttempt.update({
      where: { id: attempt.id },
      data: {
        status: "SUBMITTED",
        scorePercent,
        passed,
        gradingSnapshot: {
          correctCount,
          earnedPoints,
          totalPoints,
          totalQuestions: av.questions.length,
          passingScorePercent: av.passingScorePercent,
          breakdown,
        },
        submittedAt: now,
      },
    });

    let certificateId: string | null = null;
    let verificationCode: string | null = null;

    if (passed) {
      const issued = await issueCertificate(
        tx,
        {
          organizationId: actor.organizationId,
          userId: actor.userId,
          courseId: av.assessment.course.id,
          courseVersionId: av.courseVersionId,
          title: av.assessment.course.title,
        },
        { attemptId: attempt.id, scorePercent },
      );
      certificateId = issued.id;
      verificationCode = issued.verificationCode;
      await tx.courseEnrollment.update({
        where: { id: enrollment.id },
        data: { status: "COMPLETED" },
      });
    }

    await tx.auditLog.create({
      data: {
        organizationId: actor.organizationId,
        actorId: actor.userId,
        action: passed ? "ASSESSMENT_PASSED" : "ASSESSMENT_FAILED",
        targetType: "AssessmentAttempt",
        targetId: attempt.id,
        metadata: { scorePercent, passed, certificateId },
      },
    });

    return {
      expired: false as const,
      attemptId: attempt.id,
      scorePercent,
      passed,
      passingScorePercent: av.passingScorePercent,
      certificateId,
      verificationCode,
    };
  });

  if (result.expired) {
    throw new ConflictError("ATTEMPT_EXPIRED", "Assessment time limit expired");
  }

  return {
    attemptId: result.attemptId,
    scorePercent: result.scorePercent,
    passed: result.passed,
    passingScorePercent: result.passingScorePercent,
    certificateId: result.certificateId,
    verificationCode: result.verificationCode,
  };
}
