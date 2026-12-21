import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";
import { getEnv } from "./infra/env.js";
import { createAppMetrics, refreshOperationalGauges } from "./infra/metrics.js";
import { getPrisma } from "./infra/prisma.js";
import { getRedisCache } from "./infra/redisCache.js";
import { getRedisQueue } from "./infra/redisQueue.js";
import { AppError } from "./shared/errors/AppError.js";
import {platformRoutes} from "./modules/platform/routes.js";
import {experienceRoutes} from "./modules/experience/routes.js";
import {notificationRoutes} from "./modules/notifications/routes.js";
import { assessmentRoutes } from "./modules/assessments/assessments.routes.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { certificateRoutes } from "./modules/certificates/certificates.routes.js";
import { courseRoutes } from "./modules/courses/courses.routes.js";
import { enrollmentRoutes } from "./modules/enrollments/enrollments.routes.js";
import { organizationRoutes } from "./modules/organizations/organizations.routes.js";
import { progressRoutes } from "./modules/progress/progress.routes.js";
import { reportingRoutes } from "./modules/reporting/reporting.routes.js";
import { userRoutes } from "./modules/users/users.routes.js";
import { videoRoutes } from "./modules/videos/videos.routes.js";

export const PINO_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "*.password",
  "*.token",
  "*.playbackUrl",
  "*.newPassword",
  "*.currentPassword",
  "*.encryptedToken",
  "*.rawRefreshToken",
];

export function buildApp(): FastifyInstance {
  const env = getEnv();

  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      redact: {
        paths: PINO_REDACT_PATHS,
        censor: "[REDACTED]",
      },
    },
    requestIdHeader: "x-request-id",
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Prometheus registry (bounded labels only)
  const metrics = createAppMetrics();

  app.addHook("onResponse", (req, reply, done) => {
    const route = req.routeOptions?.url ?? "unmatched";
    if (route !== "/metrics") {
      const labels = {
        method: req.method,
        route,
        status_code: String(reply.statusCode),
      };
      metrics.httpRequestsTotal.inc(labels);
      metrics.httpRequestDuration.observe(labels, reply.elapsedTime / 1000);
    }
    done();
  });

  app.register(helmet);
  app.register(cors, {
    origin: env.FRONTEND_ORIGIN,
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE"],
    credentials: true,
  });
  app.register(cookie);

  app.register(rateLimit, {
    global: false,
    redis: getRedisCache(),
    skipOnError: true,
  });

  if (env.NODE_ENV !== "production") {
    app.register(swagger, {
      openapi: {
        info: {
          title: "Multi-Tenant B2B LMS API",
          version: "1.0.0",
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: "http",
              scheme: "bearer",
              bearerFormat: "JWT",
            },
          },
        },
      },
      transform: jsonSchemaTransform,
    });
    app.register(swaggerUi, {
      routePrefix: "/docs",
    });
  }

  app.register(
    async (api) => {
      await api.register(authRoutes);
      await api.register(notificationRoutes);
      await api.register(experienceRoutes);
      await api.register(platformRoutes);
      await api.register(organizationRoutes);
      await api.register(userRoutes);
      await api.register(courseRoutes);
      await api.register(videoRoutes);
      await api.register(enrollmentRoutes);
      await api.register(progressRoutes);
      await api.register(assessmentRoutes);
      await api.register(certificateRoutes);
      await api.register(reportingRoutes);
    },
    { prefix: "/api/v1" },
  );

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
          requestId: req.id,
        },
      });
    }

    const fastifyErr = err as {
      validation?: unknown;
      statusCode?: number;
      code?: string;
      message?: string;
    };
    if (fastifyErr.validation) {
      return reply.status(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request payload",
          details: fastifyErr.validation,
          requestId: req.id,
        },
      });
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({
        error: {
          code:
            fastifyErr.statusCode === 429
              ? "RATE_LIMIT_EXCEEDED"
              : (fastifyErr.code ?? "BAD_REQUEST"),
          message: fastifyErr.message ?? "Request rejected",
          requestId: req.id,
        },
      });
    }

    req.log.error({ err }, "Unhandled error");
    return reply.status(500).send({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected error occurred",
        requestId: req.id,
      },
    });
  });

  // Operations endpoints
  app.get(
    "/health",
    {
      schema: {
        response: {
          200: z.object({ status: z.literal("ok") }),
        },
      },
    },
    async () => ({ status: "ok" as const }),
  );

  app.get(
    "/ready",
    {
      schema: {
        response: {
          200: z.object({
            status: z.literal("ready"),
            postgres: z.literal("ok"),
            redisCache: z.literal("ok"),
            redisQueue: z.literal("ok"),
          }),
          503: z.object({
            status: z.literal("not_ready"),
            details: z.record(z.string(), z.string()),
          }),
        },
      },
    },
    async (req, reply) => {
      const details: Record<string, string> = {};
      try {
        await getPrisma().$queryRaw`SELECT 1`;
        details.postgres = "ok";
      } catch (e) {
        req.log.error({ err: e }, "Readiness check failed for postgres");
        details.postgres = "unavailable";
      }

      try {
        const cache = getRedisCache();
        if (cache.status === "wait") await cache.connect();
        await cache.ping();
        details.redisCache = "ok";
      } catch (e) {
        req.log.error({ err: e }, "Readiness check failed for redisCache");
        details.redisCache = "unavailable";
      }

      try {
        const queue = getRedisQueue();
        if (queue.status === "wait") await queue.connect();
        await queue.ping();
        details.redisQueue = "ok";
      } catch (e) {
        req.log.error({ err: e }, "Readiness check failed for redisQueue");
        details.redisQueue = "unavailable";
      }

      const ready =
        details.postgres === "ok" && details.redisCache === "ok" && details.redisQueue === "ok";

      if (!ready) {
        return reply.status(503).send({ status: "not_ready", details });
      }
      return {
        status: "ready" as const,
        postgres: "ok" as const,
        redisCache: "ok" as const,
        redisQueue: "ok" as const,
      };
    },
  );

  app.get("/metrics", async (req, reply) => {
    if (env.NODE_ENV === "production" && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip))
      return reply.code(404).send();
    await refreshOperationalGauges(metrics);
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  return app;
}
