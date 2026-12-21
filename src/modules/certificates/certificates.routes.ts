import { pageQuery } from "../../shared/pagination.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authenticate, authenticateAuthoritative, requireRole } from "../../shared/plugins/auth.js";
import {
  certificateIdParamsSchema,
  regenerateCertificateBodySchema,
  revokeCertificateBodySchema,
  verifyCodeParamsSchema,
} from "./certificates.schemas.js";
import {
  listAdminCertificates,
  listLearnerCertificates,
  regenerateCertificate,
  revokeCertificate,
  verifyCertificatePublic,
} from "./certificates.service.js";

const certStatusEnum = z.enum(["PENDING_GENERATION", "GENERATING", "ISSUED", "FAILED", "REVOKED"]);

export async function certificateRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    "/learn/certificates",
    {
      preHandler: [authenticateAuthoritative],
      schema: {
        querystring: pageQuery.extend({ id: z.string().uuid().optional() }),
        response: {
          200: z.array(
            z.object({
              id: z.string().uuid(),
              verificationCode: z.string(),
              status: certStatusEnum,
              recipientName: z.string(),
              organizationName: z.string(),
              courseTitle: z.string(),
              scorePercent: z.number().nullable(),
              issuedAt: z.string().nullable(),
              downloadUrl: z.string().url().nullable(),
            }),
          ),
        },
      },
    },
    async (req) => {
      return listLearnerCertificates(req.actor!, req.query);
    },
  );

  r.get(
    "/certificates",
    {
      preHandler: [authenticate, requireRole("SUPER_ADMIN", "CLIENT_ADMIN")],
      schema: {
        querystring: pageQuery.extend({ organizationId: z.string().uuid().optional() }),
        response: {
          200: z.array(
            z.object({
              id: z.string().uuid(),
              organizationId: z.string().uuid(),
              verificationCode: z.string(),
              status: certStatusEnum,
              recipientName: z.string(),
              organizationName: z.string(),
              courseTitle: z.string(),
              scorePercent: z.number().nullable(),
              regenerationCount: z.number(),
              issuedAt: z.string().nullable(),
            }),
          ),
        },
      },
    },
    async (req) => {
      return listAdminCertificates(req.actor!, req.query);
    },
  );

  r.post(
    "/certificates/:certificateId/regenerate",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN", "CLIENT_ADMIN")],
      schema: {
        params: certificateIdParamsSchema,
        body: regenerateCertificateBodySchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            verificationCode: z.string(),
            status: certStatusEnum,
            recipientName: z.string(),
            regenerationCount: z.number(),
          }),
        },
      },
    },
    async (req) => {
      return regenerateCertificate(req.actor!, req.params.certificateId, req.body);
    },
  );

  r.post(
    "/certificates/:certificateId/revoke",
    {
      preHandler: [authenticateAuthoritative, requireRole("SUPER_ADMIN")],
      schema: {
        params: certificateIdParamsSchema,
        body: revokeCertificateBodySchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            verificationCode: z.string(),
            status: certStatusEnum,
            revokedAt: z.string(),
          }),
        },
      },
    },
    async (req) => {
      return revokeCertificate(req.actor!, req.params.certificateId, req.body.reason);
    },
  );

  r.get(
    "/certificates/verify/:code",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        params: verifyCodeParamsSchema,
        response: {
          200: z.object({
            verificationCode: z.string(),
            status: certStatusEnum,
            recipientName: z.string(),
            organizationName: z.string(),
            courseTitle: z.string(),
            issuedAt: z.string().nullable(),
            revokedAt: z.string().nullable(),
          }),
        },
      },
    },
    async (req) => {
      return verifyCertificatePublic(req.params.code);
    },
  );
}
