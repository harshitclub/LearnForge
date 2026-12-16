import { z } from "zod";

export const playbackSessionParamsSchema = z.strictObject({
  courseId: z.string().uuid(),
  videoId: z.string().uuid(),
});

export const heartbeatBodySchema = z.strictObject({
  playbackSessionId: z.string().uuid(),
  seq: z.number().int().positive(),
  intervalStart: z.number().int().min(0),
  intervalEnd: z.number().int().min(0),
  positionSecs: z.number().int().min(0),
});
