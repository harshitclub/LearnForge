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

function isMp4MagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  // ISO BMFF / MP4 'ftyp' box signature at byte offsets 4..7
  return (
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70 // p
  );
}

export async function confirmVideoUpload(
  actor: AuthenticatedActor,
  videoId: string,
  durationSecondsOverride?: number,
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
    throw new ConflictError("UPLOAD_NOT_PENDING", "Upload is no longer pending");
  }

  const stagingKey = video.upload.stagingObjectKey;
  let headBytes = 0;
  let validMp4 = false;

  try {
    const head = await headStorageObject(stagingKey);
    headBytes = Number(head.ContentLength ?? 0);
    const headerBytes = await getStorageObjectByteRange(stagingKey, 0, 11);
    validMp4 = isMp4MagicBytes(headerBytes);
  } catch {
    validMp4 = false;
  }

  const expectedBytes = Number(video.upload.expectedBytes);
  if (!validMp4 || headBytes !== expectedBytes) {
    await deleteStorageObject(stagingKey).catch(() => {});
    await withSuperAdminBypassTx(async (tx) => {
      await tx.videoUpload.update({
        where: { id: video.upload!.id },
        data: { status: "FAILED" },
      });
      await tx.video.update({
        where: { id: video.id },
        data: { status: "FAILED" },
      });
    });
    throw new AppError(
      400,
      "INVALID_MP4_UPLOAD",
      "Uploaded file failed MP4 header or byte-size verification and was cleaned up",
    );
  }

  const finalObjectKey = `videos/${video.id}/source.mp4`;
  await copyStorageObject(stagingKey, finalObjectKey);
  await deleteStorageObject(stagingKey).catch(() => {});

  const durationSeconds = durationSecondsOverride ?? video.durationSeconds;

  const updated = await withSuperAdminBypassTx(async (tx) => {
    await tx.videoUpload.update({
      where: { id: video.upload!.id },
      data: { status: "CONFIRMED" },
    });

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
    const version = await tx.courseVersion.findFirst({
      where: { id: versionId, courseId },
    });
    if (!version) {
      throw new NotFoundError("COURSE_VERSION_NOT_FOUND", "Course version not found");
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
        metadata: { courseId, versionId, videoId: input.videoId, orderIndex: input.orderIndex },
      },
    });

    return link;
  });
}
