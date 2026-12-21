import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authenticate, authenticateAuthoritative } from "../../shared/plugins/auth.js";
import { heartbeatBodySchema, playbackSessionParamsSchema } from "./progress.schemas.js";
import { renewPlayback, createPlaybackSession, recordHeartbeat } from "./progress.service.js";

export async function progressRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/learn/playback-sessions/:id/renew",
    {
      preHandler: [authenticateAuthoritative],
      schema: { params: z.strictObject({ id: z.string().uuid() }) },
    },
    async (req) => renewPlayback(req.actor!, req.params.id),
  );
  r.post(
    "/learn/courses/:courseId/videos/:videoId/playback-sessions",
    {
      preHandler: [authenticateAuthoritative],
      schema: {
        params: playbackSessionParamsSchema,
        response: {
          201: z.object({
            playbackSessionId: z.string().uuid(),
            sessionGeneration: z.number(),
            playbackUrl: z.string().url(),
            urlExpiresAt: z.string(),
            expiresAt: z.string(),
            durationSeconds: z.number(),
            lastPositionSecs: z.number(),
            uniqueWatchedSecs: z.number(),
            isCompleted: z.boolean(),
          }),
        },
      },
    },
    async (req, reply) => {
      const session = await createPlaybackSession(
        req.actor!,
        req.params.courseId,
        req.params.videoId,
      );
      return reply.status(201).send(session);
    },
  );

  r.post(
    "/learn/progress/heartbeat",
    {
      preHandler: [authenticate],
      schema: {
        body: heartbeatBodySchema,
        response: {
          200: z.object({
            duplicate: z.boolean(),
            uniqueWatchedSecs: z.number(),
            isCompleted: z.boolean(),
            mode: z.enum(["redis", "postgres_fallback"]),
          }),
        },
      },
    },
    async (req) => {
      return recordHeartbeat(req.actor!, req.body);
    },
  );
}
