import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import {
  attachVideoBodySchema,
  confirmVideoUploadBodySchema,
  courseVersionParamsSchema,
  initVideoUploadBodySchema,
  videoIdParamsSchema,
} from "./videos.schemas.js";
import {
  attachVideoToCourseVersion,
  confirmVideoUpload,
  initVideoUpload,
} from "./videos.service.js";

export async function videoRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/videos/uploads/init",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        body: initVideoUploadBodySchema,
        response: {
          201: z.object({
            videoId: z.string().uuid(),
            uploadId: z.string().uuid(),
            stagingObjectKey: z.string(),
            presignedPutUrl: z.string().url(),
            expiresAt: z.string(),
          }),
        },
      },
    },
    async (req, reply) => {
      const result = await initVideoUpload(req.actor!, req.body);
      return reply.status(201).send(result);
    },
  );

  r.post(
    "/videos/:videoId/uploads/confirm",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: videoIdParamsSchema,
        body: confirmVideoUploadBodySchema,
        response: {
          200: z.object({
            videoId: z.string().uuid(),
            status: z.enum(["UPLOADING", "PROCESSING", "READY", "FAILED"]),
            finalObjectKey: z.string(),
            durationSeconds: z.number(),
            sizeBytes: z.number(),
          }),
        },
      },
    },
    async (req) => {
      return confirmVideoUpload(
        req.actor!,
        req.params.videoId,
        req.body.durationSeconds,
      );
    },
  );

  r.post(
    "/courses/:courseId/versions/:versionId/videos",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: courseVersionParamsSchema,
        body: attachVideoBodySchema,
        response: {
          201: z.object({
            id: z.string().uuid(),
            courseVersionId: z.string().uuid(),
            videoId: z.string().uuid(),
            orderIndex: z.number(),
            isRequired: z.boolean(),
          }),
        },
      },
    },
    async (req, reply) => {
      const link = await attachVideoToCourseVersion(
        req.actor!,
        req.params.courseId,
        req.params.versionId,
        req.body,
      );
      return reply.status(201).send(link);
    },
  );
}
