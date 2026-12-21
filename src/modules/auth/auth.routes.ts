import { accountRoutes } from "./account.js";
import { deviceLabel } from "./session.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getEnv } from "../../infra/env.js";
import {
  authenticateAuthoritative,
  verifyCookieCsrfOrigin,
} from "../../shared/plugins/auth.js";
import { authRateLimitFallback } from "../../shared/plugins/rateLimitFallback.js";
import {
  acceptInviteBodySchema,
  authSuccessResponseSchema,
  forgotPasswordBodySchema,
  loginBodySchema,
  resetPasswordBodySchema,
  signupBodySchema,
  verifyEmailBodySchema,
} from "./auth.schemas.js";
import {
  acceptInvite,
  loginUser,
  logoutRefreshToken,
  getProfile,
  resendVerification,
  requestPasswordReset,
  resetPassword,
  rotateRefreshToken,
  signupWithDomain,
  verifyEmail,
} from "./auth.service.js";

const REFRESH_COOKIE_NAME = "lf_refresh";

function setRefreshCookie(reply: FastifyReply, rawToken: string) {
  const isProd = getEnv().NODE_ENV === "production";
  reply.setCookie(REFRESH_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    path: "/api/v1/auth",
    maxAge: 14 * 24 * 60 * 60,
  });
}

function clearRefreshCookie(reply: FastifyReply) {
  const isProd = getEnv().NODE_ENV === "production";
  reply.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    path: "/api/v1/auth",
  });
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  accountRoutes(app, clearRefreshCookie);
  r.get("/auth/me", { preHandler: [authenticateAuthoritative] }, async (req) =>
    getProfile(req.actor!),
  );
  r.post(
    "/auth/resend-verification",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(5, 60000)],
      schema: { body: forgotPasswordBodySchema },
    },
    async (req) => resendVerification(req.body.email),
  );
  r.post(
    "/auth/login",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(10, 60_000)],
      schema: {
        body: loginBodySchema,
        response: { 200: authSuccessResponseSchema },
      },
    },
    async (req, reply) => {
      const result = await loginUser(
        req.body.email,
        req.body.password,
        deviceLabel(req.headers["user-agent"]),
      );
      setRefreshCookie(reply, result.rawRefreshToken);
      return { accessToken: result.accessToken, user: result.user };
    },
  );

  r.post(
    "/auth/refresh",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      preHandler: [verifyCookieCsrfOrigin],
      schema: {
        response: { 200: authSuccessResponseSchema },
      },
    },
    async (req, reply) => {
      const rawToken = req.cookies[REFRESH_COOKIE_NAME] ?? "";
      const session = await rotateRefreshToken(rawToken);
      setRefreshCookie(reply, session.rawRefreshToken);
      return {
        accessToken: session.accessToken,
        user: session.user,
      };
    },
  );

  r.post(
    "/auth/logout",
    {
      preHandler: [verifyCookieCsrfOrigin],
      schema: {
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req, reply) => {
      await logoutRefreshToken(req.cookies[REFRESH_COOKIE_NAME]);
      clearRefreshCookie(reply);
      return { ok: true as const };
    },
  );

  r.post(
    "/auth/forgot-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(5, 60_000)],
      schema: {
        body: forgotPasswordBodySchema,
        response: { 200: z.object({ message: z.string() }) },
      },
    },
    async (req) => {
      await requestPasswordReset(req.body.email);
      return {
        message:
          "If an active account exists, a password reset email has been queued.",
      };
    },
  );

  r.post(
    "/auth/reset-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(5, 60_000)],
      schema: {
        body: resetPasswordBodySchema,
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req) => {
      await resetPassword(req.body.token, req.body.newPassword);
      return { ok: true as const };
    },
  );

  r.post(
    "/auth/accept-invite",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(10, 60_000)],
      schema: {
        body: acceptInviteBodySchema,
        response: { 200: authSuccessResponseSchema },
      },
    },
    async (req, reply) => {
      const session = await acceptInvite(
        req.body,
        deviceLabel(req.headers["user-agent"]),
      );
      setRefreshCookie(reply, session.rawRefreshToken);
      return {
        accessToken: session.accessToken,
        user: session.user,
      };
    },
  );

  r.post(
    "/auth/signup",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(10, 60_000)],
      schema: {
        body: signupBodySchema,
        response: {
          201: z.object({
            verificationRequired: z.literal(true),
            message: z.string(),
          }),
        },
      },
    },
    async (req, reply) => {
      const result = await signupWithDomain(req.body);
      return reply.status(201).send(result);
    },
  );

  r.post(
    "/auth/verify-email",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      preHandler: [authRateLimitFallback(10, 60_000)],
      schema: {
        body: verifyEmailBodySchema,
        response: { 200: z.object({ verified: z.literal(true) }) },
      },
    },
    async (req) => {
      return verifyEmail(req.body.token);
    },
  );
}
