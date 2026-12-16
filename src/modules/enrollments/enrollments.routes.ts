import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  authenticate,
  authenticateAuthoritative,
  requireRole,
} from "../../shared/plugins/auth.js";
import {
  createEnrollmentBodySchema,
  enrollmentIdParamsSchema,
  revokeEnrollmentBodySchema,
} from "./enrollments.schemas.js";
import {
  enrollUserInCourse,
  listMyCourses,
  revokeEnrollment,
} from "./enrollments.service.js";

export async function enrollmentRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/enrollments",
    {
      preHandler: [
        authenticateAuthoritative,
        requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
      ],
      schema: {
        body: createEnrollmentBodySchema,
        response: {
          201: z.object({
            id: z.string().uuid(),
            organizationId: z.string().uuid(),
            userId: z.string().uuid(),
            courseId: z.string().uuid(),
            courseVersionId: z.string().uuid(),
            status: z.enum(["ACTIVE", "COMPLETED", "REVOKED"]),
            assignedAt: z.string(),
          }),
        },
      },
    },
    async (req, reply) => {
      const created = await enrollUserInCourse(req.actor!, req.body);
      return reply.status(201).send(created);
    },
  );

  r.patch(
    "/enrollments/:enrollmentId/revoke",
    {
      preHandler: [
        authenticateAuthoritative,
        requireRole("SUPER_ADMIN", "CLIENT_ADMIN"),
      ],
      schema: {
        params: enrollmentIdParamsSchema,
        body: revokeEnrollmentBodySchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            status: z.enum(["ACTIVE", "COMPLETED", "REVOKED"]),
          }),
        },
      },
    },
    async (req) => {
      return revokeEnrollment(
        req.actor!,
        req.params.enrollmentId,
        req.body.organizationId,
      );
    },
  );

  r.get(
    "/learn/courses",
    {
      preHandler: [authenticate],
      schema: {
        response: {
          200: z.array(
            z.object({
              enrollmentId: z.string().uuid(),
              courseId: z.string().uuid(),
              courseVersionId: z.string().uuid(),
              title: z.string(),
              description: z.string(),
              isAssessmentUnlocked: z.boolean(),
              videos: z.array(
                z.object({
                  videoId: z.string().uuid(),
                  title: z.string(),
                  orderIndex: z.number(),
                  durationSeconds: z.number(),
                  isRequired: z.boolean(),
                  isCompleted: z.boolean(),
                  isLocked: z.boolean(),
                  uniqueWatchedSecs: z.number(),
                  lastPositionSecs: z.number(),
                }),
              ),
            }),
          ),
        },
      },
    },
    async (req) => {
      return listMyCourses(req.actor!);
    },
  );
}
