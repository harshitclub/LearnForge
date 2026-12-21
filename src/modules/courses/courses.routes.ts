import { pageQuery } from "../../shared/pagination.js";
import {resourceRoutes} from "./resources.js";
import {editorRoutes} from "./editor.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authenticate, authenticateAuthoritative, requireRole } from "../../shared/plugins/auth.js";
import {
  accessOrgParamsSchema,
  courseIdParamsSchema,
  createCourseBodySchema,
  grantAccessBodySchema,
  versionParamsSchema,
} from "./courses.schemas.js";
import {
  createCourse,
  createCourseVersion,
  getCourseDetail,
  getAuthoringVersion,
  grantCourseAccess,
  listCourses,
  publishCourseVersion,
  revokeCourseAccess,
} from "./courses.service.js";

const versionResponseSchema = z.object({
  id: z.string().uuid(),
  versionNumber: z.number(),
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]),
  publishedAt: z.string().nullable(),
});

export async function courseRoutes(app: FastifyInstance): Promise<void> {
  editorRoutes(app);resourceRoutes(app);
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    "/courses",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        body: createCourseBodySchema,
        response: {
          201: z.object({
            id: z.string().uuid(),
            title: z.string(),
            description: z.string(),
            status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
            versions: z.array(versionResponseSchema),
          }),
        },
      },
    },
    async (req, reply) => {
      const created = await createCourse(req.actor!, req.body);
      return reply.status(201).send(created);
    },
  );

  r.get(
    "/courses",
    {
      preHandler: [authenticate, requireRole("SUPER_ADMIN", "CLIENT_ADMIN")],
      schema: {
        querystring: pageQuery,
        response: {
          200: z.array(
            z.object({
              id: z.string().uuid(),
              title: z.string(),
              description: z.string(),
              status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
              licensedOrganizationsCount: z.number(),
              versions: z.array(versionResponseSchema),
            }),
          ),
        },
      },
    },
    async (req) => {
      return listCourses(req.actor!, req.query);
    },
  );

  r.get(
    "/courses/:courseId",
    {
      preHandler: [authenticate, requireRole("SUPER_ADMIN", "CLIENT_ADMIN")],
      schema: {
        params: courseIdParamsSchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            title: z.string(),
            description: z.string(),
            status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]),
            versions: z.array(versionResponseSchema),
            licensedOrganizationIds: z.array(z.string().uuid()),
          }),
        },
      },
    },
    async (req) => {
      return getCourseDetail(req.actor!, req.params.courseId);
    },
  );

  // This response contains the answer key. Never expose it through the client catalog.
  r.get(
    "/courses/:courseId/versions/:versionId",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: { params: versionParamsSchema },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return getAuthoringVersion(req.params.courseId, req.params.versionId);
    },
  );

  r.post(
    "/courses/:courseId/versions",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: courseIdParamsSchema,
        response: {
          201: versionResponseSchema.extend({ courseId: z.string().uuid() }),
        },
      },
    },
    async (req, reply) => {
      const created = await createCourseVersion(req.actor!, req.params.courseId);
      return reply.status(201).send(created);
    },
  );

  r.post(
    "/courses/:courseId/versions/:versionId/publish",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: versionParamsSchema,
        response: {
          200: versionResponseSchema.extend({ courseId: z.string().uuid() }),
        },
      },
    },
    async (req) => {
      return publishCourseVersion(req.actor!, req.params.courseId, req.params.versionId);
    },
  );

  r.post(
    "/courses/:courseId/access",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: courseIdParamsSchema,
        body: grantAccessBodySchema,
        response: {
          201: z.object({
            id: z.string().uuid(),
            organizationId: z.string().uuid(),
            courseId: z.string().uuid(),
            grantedAt: z.string(),
          }),
        },
      },
    },
    async (req, reply) => {
      const access = await grantCourseAccess(
        req.actor!,
        req.params.courseId,
        req.body.organizationId,
      );
      return reply.status(201).send(access);
    },
  );

  r.delete(
    "/courses/:courseId/access/:organizationId",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: accessOrgParamsSchema,
        response: { 200: z.object({ revoked: z.literal(true) }) },
      },
    },
    async (req) => {
      return revokeCourseAccess(req.actor!, req.params.courseId, req.params.organizationId);
    },
  );
}
