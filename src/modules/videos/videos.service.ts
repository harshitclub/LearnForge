import { movieDuration } from "./duration.js";
import { lockCourse } from "../courses/draft.js";
import { randomUUID } from "node:crypto";
import { withSuperAdminBypassTx } from "../../infra/prisma.js";
import {
  copyStorageObject,
  createPresignedPutUrl,
  deleteStorageObject,
  getStorageObjectByteRange,
  headStorageObject,
} from "../../infra/storage.js";
import {
  AppError,
  ConflictError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";

const UPLOAD_TTL_MS = 60 * 60 * 1000;

export async function initVideoUpload(
  actor: AuthenticatedActor,
  input: {
    title: string;
    contentType: "video/mp4";
    expectedBytes: number;
    durationSeconds: number;
  },
) {
  const videoId = randomUUID();
  const stagingObjectKey = `staging/videos/${videoId}.mp4`;
  const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);

  const created = await withSuperAdminBypassTx(async (tx) => {
    const video = await tx.video.create({
      data: {
        id: videoId,
        title: input.title,
        durationSeconds: input.durationSeconds,
        sizeBytes: BigInt(input.expectedBytes),
        status: "UPLOADING",
        upload: {
          create: {
            stagingObjectKey,
            expectedBytes: BigInt(input.expectedBytes),
            contentType: input.contentType,
            status: "PENDING",
            expiresAt,
          },
        },
      },
      include: { upload: true },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "VIDEO_UPLOAD_INITIATED",
        targetType: "Video",
        targetId: video.id,
        metadata: { title: input.title, expectedBytes: input.expectedBytes },
      },
    });

    return video;
  });

  const presignedPutUrl = await createPresignedPutUrl({
    key: stagingObjectKey,
    contentType: input.contentType,
    contentLength: input.expectedBytes,
    expiresInSeconds: 3600,
  });

  return {
    videoId: created.id,
    uploadId: created.upload!.id,
    stagingObjectKey,
    presignedPutUrl,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function confirmVideoUpload(
  actor: AuthenticatedActor,
  videoId: string,
) {
  const video = await withSuperAdminBypassTx((tx) =>
    tx.video.findUnique({
      where: { id: videoId },
      include: { upload: true },
    }),
  );

  if (!video || !video.upload) {
    throw new NotFoundError("VIDEO_UPLOAD_NOT_FOUND", "Video upload not found");
  }
  if (video.status === "READY" && video.finalObjectKey) {
    return {
      videoId: video.id,
      status: video.status,
      finalObjectKey: video.finalObjectKey,
      durationSeconds: video.durationSeconds,
      sizeBytes: Number(video.sizeBytes),
    };
  }
  if (video.upload.status !== "PENDING") {
    throw new ConflictError(
      "UPLOAD_NOT_PENDING",
      "Upload is no longer pending",
    );
  }

  const stagingKey = video.upload.stagingObjectKey;
  let durationSeconds: number | null,
    headBytes: number,
    etag: string | undefined;
  try {
    const head = await headStorageObject(stagingKey);
    headBytes = Number(head.ContentLength);
    etag = head.ETag;
    durationSeconds =
      headBytes === Number(video.upload.expectedBytes)
        ? await movieDuration(headBytes, (start, end) =>
            getStorageObjectByteRange(stagingKey, start, end),
          )
        : null;
  } catch {
    throw new AppError(
      503,
      "UPLOAD_CHECK_UNAVAILABLE",
      "Could not read the upload. Retry confirmation.",
    );
  }
  if (!durationSeconds) {
    await deleteStorageObject(stagingKey).catch(() => {});
    await withSuperAdminBypassTx(async (tx) => {
      const marked = await tx.videoUpload.updateMany({
        where: { id: video.upload!.id, status: "PENDING" },
        data: { status: "FAILED" },
      });
      if (!marked.count) return;
      await tx.video.update({
        where: { id: video.id },
        data: { status: "FAILED" },
      });
    });
    throw new AppError(
      400,
      "INVALID_MP4_UPLOAD",
      "Upload failed MP4 header, movie duration or byte-size validation",
    );
  }

  const finalObjectKey = `videos/${video.id}/source.mp4`;
  try {
    await copyStorageObject(stagingKey, finalObjectKey, etag);
  } catch {
    throw new AppError(503, "UPLOAD_COPY_FAILED", "Retry confirmation");
  }
  const updated = await withSuperAdminBypassTx(async (tx) => {
    const claim = await tx.videoUpload.updateMany({
      where: { id: video.upload!.id, status: "PENDING" },
      data: { status: "CONFIRMED" },
    });

    if (!claim.count)
      throw new ConflictError(
        "UPLOAD_CHANGED",
        "Upload has already been processed",
      );
    const v = await tx.video.update({
      where: { id: video.id },
      data: {
        status: "READY",
        finalObjectKey,
        sizeBytes: BigInt(headBytes),
        durationSeconds,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "VIDEO_UPLOAD_CONFIRMED",
        targetType: "Video",
        targetId: v.id,
        metadata: { finalObjectKey, sizeBytes: headBytes, durationSeconds },
      },
    });

    return v;
  });

  await deleteStorageObject(stagingKey).catch(() => {});
  return {
    videoId: updated.id,
    status: updated.status,
    finalObjectKey: updated.finalObjectKey!,
    durationSeconds: updated.durationSeconds,
    sizeBytes: Number(updated.sizeBytes),
  };
}

export async function attachVideoToCourseVersion(
  actor: AuthenticatedActor,
  courseId: string,
  versionId: string,
  input: { videoId: string; orderIndex: number; isRequired: boolean },
) {
  return withSuperAdminBypassTx(async (tx) => {
    await lockCourse(tx, courseId);
    await tx.$queryRaw`SELECT id FROM "CourseVersion" WHERE id = ${versionId}::uuid AND course_id = ${courseId}::uuid FOR UPDATE`;
    const version = await tx.courseVersion.findFirst({
      where: { id: versionId, courseId },
    });
    if (!version) {
      throw new NotFoundError(
        "COURSE_VERSION_NOT_FOUND",
        "Course version not found",
      );
    }
    if (version.status !== "DRAFT") {
      throw new ConflictError(
        "VERSION_IMMUTABLE",
        "Cannot modify playlist of a non-DRAFT course version",
      );
    }

    const video = await tx.video.findUnique({ where: { id: input.videoId } });
    if (!video || video.status !== "READY") {
      throw new AppError(
        400,
        "VIDEO_NOT_READY",
        "Only READY videos can be added to a playlist",
      );
    }

    const existing = await tx.courseVersionVideo.findFirst({
      where: {
        courseVersionId: versionId,
        OR: [{ videoId: input.videoId }, { orderIndex: input.orderIndex }],
      },
    });
    if (existing) {
      if (
        existing.videoId === input.videoId &&
        existing.orderIndex === input.orderIndex &&
        existing.isRequired === input.isRequired
      )
        return existing;
      throw new ConflictError(
        "PLAYLIST_CHANGED",
        "Lesson order changed. Reload the version before continuing.",
      );
    }
    const link = await tx.courseVersionVideo.create({
      data: {
        courseVersionId: versionId,
        videoId: input.videoId,
        orderIndex: input.orderIndex,
        isRequired: input.isRequired,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: null,
        actorId: actor.userId,
        action: "COURSE_VERSION_VIDEO_LINKED",
        targetType: "CourseVersionVideo",
        targetId: link.id,
        metadata: {
          courseId,
          versionId,
          videoId: input.videoId,
          orderIndex: input.orderIndex,
        },
      },
    });

    return link;
  });
}
