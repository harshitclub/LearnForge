import { randomUUID } from "node:crypto";
import { generateSecret, generateURI, verifySync } from "otplib";
import {
  decryptSensitiveText,
  encryptSensitiveText,
  generateRandomToken,
  hashPassword,
  normalizeEmail,
  sha256Hex,
  signAccessJwt,
  signMfaChallengeJwt,
  verifyMfaChallengeJwt,
  verifyPassword,
} from "../../infra/crypto.js";
import { withSuperAdminBypassTx } from "../../infra/prisma.js";
import { getRedisCache } from "../../infra/redisCache.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from "../../shared/errors/AppError.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";
import { lockOrgAndCheckSeats } from "../organizations/seatAllocator.js";
import { invalidateUserAuthz } from "./authzCache.js";

const REFRESH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const REFRESH_GRACE_MS = 10_000;
const RESET_TTL_MS = 60 * 60 * 1000;
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

async function issueSessionTokens(params: {
  userId: string;
  organizationId: string;
  email: string;
  fullName: string;
  role: "SUPER_ADMIN" | "CLIENT_ADMIN" | "EMPLOYEE";
  tokenVersion: number;
  familyId?: string;
}) {
  const rawRefreshToken = generateRandomToken(48);
  const tokenHash = sha256Hex(rawRefreshToken);
  const familyId = params.familyId ?? randomUUID();

  await withSuperAdminBypassTx(async (tx) => {
    await tx.refreshToken.create({
      data: {
        userId: params.userId,
        familyId,
        tokenHash,
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      },
    });
  });

  const accessToken = signAccessJwt({
    sub: params.userId,
    orgId: params.organizationId,
    role: params.role,
    tv: params.tokenVersion,
  });

  return {
    accessToken,
    rawRefreshToken,
    user: {
      id: params.userId,
      organizationId: params.organizationId,
      email: params.email,
      fullName: params.fullName,
      role: params.role,
    },
  };
}

export async function loginUser(emailInput: string, password: string) {
  const email = normalizeEmail(emailInput);

  const user = await withSuperAdminBypassTx(async (tx) => {
    return tx.user.findUnique({
      where: { email },
      include: { organization: { select: { status: true } } },
    });
  });

  if (!user) {
    throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password");
  }

  const valid = await verifyPassword(user.passwordHash, password);
  if (!valid) {
    throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password");
  }

  if (user.status !== "ACTIVE") {
    throw new ForbiddenError("USER_INACTIVE", "User account is not active");
  }

  if (user.organization.status !== "ACTIVE") {
    throw new ForbiddenError("ORG_SUSPENDED", "Organization is suspended");
  }

  if (user.role === "SUPER_ADMIN" && user.mfaEnabled) {
    const challenge = signMfaChallengeJwt(user.id);
    try {
      const redis = getRedisCache();
      if (redis.status === "wait") await redis.connect();
      await redis.set(`v1:mfa:jti:${challenge.jti}`, user.id, "EX", 300);
    } catch {
      // If Redis is unavailable, fail securely on MFA challenge issuance
      throw new ForbiddenError(
        "MFA_SERVICE_UNAVAILABLE",
        "MFA verification service temporarily unavailable",
      );
    }
    return {
      mfaRequired: true as const,
      mfaChallengeToken: challenge.token,
      rawRefreshToken: null,
    };
  }

  const mfaPending = user.role === "SUPER_ADMIN" && !user.mfaEnabled;

  const session = await issueSessionTokens({
    userId: user.id,
    organizationId: user.organizationId,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });

  if (mfaPending) {
    return {
      mfaRequired: false as const,
      accessToken: signAccessJwt({
        sub: user.id,
        orgId: user.organizationId,
        role: user.role,
        tv: user.tokenVersion,
        mfaPending: true,
      }),
      user: session.user,
      rawRefreshToken: null,
    };
  }

  return {
    mfaRequired: false as const,
    accessToken: session.accessToken,
    user: session.user,
    rawRefreshToken: session.rawRefreshToken,
  };
}

export async function setupMfa(userId: string) {
  const user = await withSuperAdminBypassTx(async (tx) => {
    return tx.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true, mfaEnabled: true },
    });
  });

  if (!user || user.role !== "SUPER_ADMIN") {
    throw new ForbiddenError("INSUFFICIENT_ROLE", "MFA setup is for SUPER_ADMIN");
  }
  if (user.mfaEnabled) {
    throw new ConflictError("MFA_ALREADY_ENABLED", "MFA is already enabled");
  }

  const secret = generateSecret();
  const otpauthUri = generateURI({
    issuer: "LearnForge LMS",
    label: user.email,
    secret,
  });

  await withSuperAdminBypassTx(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { mfaSecretEnc: encryptSensitiveText(secret) },
    });
  });

  return { secret, otpauthUri };
}

export async function enableMfa(userId: string, code: string) {
  const recoveryCodes: string[] = [];

  await withSuperAdminBypassTx(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, mfaSecretEnc: true, mfaEnabled: true },
    });
    if (!user?.mfaSecretEnc) {
      throw new NotFoundError("MFA_NOT_INITIALIZED", "Run MFA setup first");
    }
    if (user.mfaEnabled) {
      throw new ConflictError("MFA_ALREADY_ENABLED", "MFA is already enabled");
    }

    const secret = decryptSensitiveText(user.mfaSecretEnc);
    const result = verifySync({ secret, token: code });
    if (!result.valid) {
      throw new UnauthorizedError("INVALID_MFA_CODE", "Invalid TOTP code");
    }

    await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    for (let i = 0; i < 8; i++) {
      const raw = generateRandomToken(9);
      recoveryCodes.push(raw);
    }

    await tx.mfaRecoveryCode.createMany({
      data: recoveryCodes.map((raw) => ({
        userId,
        codeHash: sha256Hex(raw),
      })),
    });

    await tx.user.update({
      where: { id: userId },
      data: { mfaEnabled: true },
    });
  });

  await invalidateUserAuthz(userId);
  return { mfaEnabled: true, recoveryCodes };
}

export async function verifyMfaChallenge(
  mfaChallengeToken: string,
  code: string,
) {
  let challenge;
  try {
    challenge = verifyMfaChallengeJwt(mfaChallengeToken);
  } catch {
    throw new UnauthorizedError("INVALID_MFA_TOKEN", "Invalid or expired MFA challenge");
  }

  // Enforce single-use MFA challenge token via atomic Redis DEL
  try {
    const redis = getRedisCache();
    if (redis.status === "wait") await redis.connect();
    const deleted = await redis.del(`v1:mfa:jti:${challenge.jti}`);
    if (deleted !== 1) {
      throw new UnauthorizedError(
        "MFA_TOKEN_ALREADY_USED",
        "MFA challenge token has already been used or expired",
      );
    }
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    throw new ForbiddenError(
      "MFA_SERVICE_UNAVAILABLE",
      "MFA verification service temporarily unavailable",
    );
  }

  const user = await withSuperAdminBypassTx(async (tx) => {
    const u = await tx.user.findUnique({
      where: { id: challenge.sub },
      include: { organization: { select: { status: true } } },
    });
    if (!u || !u.mfaEnabled || !u.mfaSecretEnc) {
      throw new UnauthorizedError("MFA_NOT_ENABLED", "MFA is not enabled");
    }
    if (u.status !== "ACTIVE" || u.organization.status !== "ACTIVE") {
      throw new ForbiddenError("ACCOUNT_INACTIVE", "Account or organization inactive");
    }

    const secret = decryptSensitiveText(u.mfaSecretEnc);
    let totpValid = false;
    if (/^\d{6}$/.test(code)) {
      try {
        totpValid = verifySync({ secret, token: code }).valid;
      } catch {
        totpValid = false;
      }
    }

    if (!totpValid) {
      const codeHash = sha256Hex(code);
      const consumed = await tx.mfaRecoveryCode.updateMany({
        where: { userId: u.id, codeHash, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (consumed.count !== 1) {
        throw new UnauthorizedError("INVALID_MFA_CODE", "Invalid MFA code");
      }
    }

    return u;
  });

  return issueSessionTokens({
    userId: user.id,
    organizationId: user.organizationId,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
}

export async function rotateRefreshToken(rawToken: string) {
  const tokenHash = sha256Hex(rawToken);

  const result = await withSuperAdminBypassTx(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        user_id: string;
        family_id: string;
        used_at: Date | null;
        revoked_at: Date | null;
        expires_at: Date;
      }>
    >`
      SELECT id, user_id, family_id, used_at, revoked_at, expires_at
      FROM "RefreshToken"
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;

    const existing = rows[0];
    if (!existing) {
      throw new UnauthorizedError("INVALID_REFRESH_TOKEN", "Invalid refresh token");
    }

    if (existing.revoked_at || existing.expires_at < new Date()) {
      throw new UnauthorizedError("REFRESH_TOKEN_EXPIRED", "Refresh token expired or revoked");
    }

    // Concurrent refresh protection vs replay detection
    if (existing.used_at) {
      const elapsedMs = Date.now() - existing.used_at.getTime();
      if (elapsedMs <= REFRESH_GRACE_MS) {
        throw new ConflictError(
          "REFRESH_IN_PROGRESS",
          "Concurrent refresh already in progress",
        );
      }
      // Replay attack detected: revoke entire family and commit before throwing
      await tx.refreshToken.updateMany({
        where: { familyId: existing.family_id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return { replayDetected: true as const };
    }

    const user = await tx.user.findUnique({
      where: { id: existing.user_id },
      include: { organization: { select: { status: true } } },
    });

    if (!user || user.status !== "ACTIVE" || user.organization.status !== "ACTIVE") {
      await tx.refreshToken.updateMany({
        where: { familyId: existing.family_id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return { accountInactive: true as const };
    }

    const nextRawToken = generateRandomToken(48);
    const nextToken = await tx.refreshToken.create({
      data: {
        userId: user.id,
        familyId: existing.family_id,
        tokenHash: sha256Hex(nextRawToken),
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      },
    });

    await tx.refreshToken.update({
      where: { id: existing.id },
      data: { usedAt: new Date(), replacedByTokenId: nextToken.id },
    });

    const accessToken = signAccessJwt({
      sub: user.id,
      orgId: user.organizationId,
      role: user.role,
      tv: user.tokenVersion,
    });

    return {
      replayDetected: false as const,
      accountInactive: false as const,
      accessToken,
      rawRefreshToken: nextRawToken,
      user: {
        id: user.id,
        organizationId: user.organizationId,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
      },
    };
  });

  if (result.replayDetected) {
    throw new UnauthorizedError(
      "REFRESH_TOKEN_REUSE",
      "Refresh token reuse detected; session revoked",
    );
  }
  if (result.accountInactive) {
    throw new ForbiddenError("ACCOUNT_INACTIVE", "Account or organization inactive");
  }

  return result;
}

export async function logoutRefreshToken(rawToken?: string) {
  if (!rawToken) return;
  const tokenHash = sha256Hex(rawToken);
  await withSuperAdminBypassTx(async (tx) => {
    const existing = await tx.refreshToken.findUnique({
      where: { tokenHash },
      select: { familyId: true },
    });
    if (existing) {
      await tx.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
  });
}

export async function requestPasswordReset(emailInput: string) {
  const email = normalizeEmail(emailInput);
  const rawToken = generateRandomToken(32);

  await withSuperAdminBypassTx(async (tx) => {
    const user = await tx.user.findUnique({
      where: { email },
      select: { id: true, organizationId: true, status: true },
    });
    if (!user || user.status !== "ACTIVE") return;

    await tx.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256Hex(rawToken),
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
      },
    });

    await writeOutboxEvent(tx, {
      organizationId: user.organizationId,
      eventType: "SEND_PASSWORD_RESET_EMAIL",
      payload: {
        userId: user.id,
        recipientEmail: email,
        encryptedToken: encryptSensitiveText(rawToken),
      },
    });
  });
}

export async function resetPassword(rawToken: string, newPassword: string) {
  const tokenHash = sha256Hex(rawToken);
  const newHash = await hashPassword(newPassword);

  const userId = await withSuperAdminBypassTx(async (tx) => {
    const record = await tx.passwordResetToken.findUnique({
      where: { tokenHash },
    });
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new UnauthorizedError("INVALID_RESET_TOKEN", "Invalid or expired reset token");
    }

    await tx.passwordResetToken.update({
      where: { id: record.id },
      data: { usedAt: new Date() },
    });

    await tx.user.update({
      where: { id: record.userId },
      data: {
        passwordHash: newHash,
        tokenVersion: { increment: 1 },
      },
    });

    await tx.refreshToken.updateMany({
      where: { userId: record.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return record.userId;
  });

  await invalidateUserAuthz(userId);
}

export async function acceptInvite(input: {
  token: string;
  fullName: string;
  password: string;
}) {
  const tokenHash = sha256Hex(input.token);
  const passwordHash = await hashPassword(input.password);
  const now = new Date();

  const created = await withSuperAdminBypassTx(async (tx) => {
    const invite = await tx.invitation.findUnique({
      where: { tokenHash },
    });
    if (!invite || invite.status !== "PENDING" || invite.expiresAt <= now) {
      throw new UnauthorizedError(
        "INVITE_INVALID_OR_EXPIRED",
        "Invitation is invalid or has expired",
      );
    }

    // Lock Organization first to serialize with concurrent seat operations
    await lockOrgAndCheckSeats(tx, invite.organizationId, 0);

    const existingUser = await tx.user.findUnique({
      where: { email: invite.email },
      select: { id: true },
    });
    if (existingUser) {
      throw new ConflictError("EMAIL_ALREADY_EXISTS", "Email is already registered");
    }

    const claimed = await tx.invitation.updateMany({
      where: { id: invite.id, status: "PENDING" },
      data: { status: "ACCEPTED", acceptedAt: now },
    });
    if (claimed.count !== 1) {
      throw new ConflictError("INVITE_ALREADY_USED", "Invitation has already been accepted");
    }

    const user = await tx.user.create({
      data: {
        organizationId: invite.organizationId,
        email: invite.email,
        fullName: input.fullName,
        passwordHash,
        role: invite.role,
        status: "ACTIVE",
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: invite.organizationId,
        actorId: user.id,
        action: "INVITE_ACCEPTED",
        targetType: "User",
        targetId: user.id,
        metadata: { email: user.email, role: user.role },
      },
    });

    return user;
  });

  return issueSessionTokens({
    userId: created.id,
    organizationId: created.organizationId,
    email: created.email,
    fullName: created.fullName,
    role: created.role,
    tokenVersion: created.tokenVersion,
  });
}

export async function signupWithDomain(input: {
  email: string;
  fullName: string;
  password: string;
}) {
  const email = normalizeEmail(input.email);
  const domain = email.split("@")[1] ?? "";
  if (!domain) {
    throw new ForbiddenError("DOMAIN_NOT_ALLOWED", "Invalid email domain");
  }

  const passwordHash = await hashPassword(input.password);
  const rawToken = generateRandomToken(32);
  const now = new Date();

  await withSuperAdminBypassTx(async (tx) => {
    const domainMatches = await tx.organizationDomain.findMany({
      where: { domain },
      select: { organizationId: true },
    });
    if (domainMatches.length === 0) {
      throw new ForbiddenError(
        "DOMAIN_NOT_ALLOWED",
        "Your email domain is not authorized for self-signup",
      );
    }
    if (domainMatches.length > 1) {
      throw new ConflictError(
        "DOMAIN_AMBIGUOUS",
        "Email domain matches multiple organizations; use an invitation link",
      );
    }

    const orgId = domainMatches[0]!.organizationId;

    // Check if an active invitation exists for this email in the org (dedup seat)
    const pendingInvite = await tx.invitation.findFirst({
      where: {
        organizationId: orgId,
        email,
        status: "PENDING",
        expiresAt: { gt: now },
      },
      select: { id: true, role: true },
    });

    // Lock Organization row; consume 1 seat only if no active EMPLOYEE invite exists
    const needsNewSeat = pendingInvite ? 0 : 1;
    await lockOrgAndCheckSeats(tx, orgId, needsNewSeat);

    const existingUser = await tx.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (existingUser) {
      throw new ConflictError("EMAIL_ALREADY_EXISTS", "Email is already registered");
    }

    if (pendingInvite) {
      await tx.invitation.update({
        where: { id: pendingInvite.id },
        data: { status: "ACCEPTED", acceptedAt: now },
      });
    }

    const user = await tx.user.create({
      data: {
        organizationId: orgId,
        email,
        fullName: input.fullName,
        passwordHash,
        role: pendingInvite?.role ?? "EMPLOYEE",
        status: "PENDING_VERIFICATION",
      },
    });

    await tx.emailVerificationToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256Hex(rawToken),
        expiresAt: new Date(Date.now() + VERIFY_TTL_MS),
      },
    });

    await writeOutboxEvent(tx, {
      organizationId: orgId,
      eventType: "SEND_VERIFICATION_EMAIL",
      payload: {
        userId: user.id,
        recipientEmail: email,
        fullName: input.fullName,
        encryptedToken: encryptSensitiveText(rawToken),
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: orgId,
        actorId: user.id,
        action: "EMPLOYEE_SELF_SIGNUP",
        targetType: "User",
        targetId: user.id,
        metadata: { email, deduplicatedInvite: Boolean(pendingInvite) },
      },
    });
  });

  return {
    verificationRequired: true as const,
    message: "Account created. Please check your email to verify your address.",
  };
}

export async function verifyEmail(rawToken: string) {
  const tokenHash = sha256Hex(rawToken);
  const now = new Date();

  const userId = await withSuperAdminBypassTx(async (tx) => {
    const record = await tx.emailVerificationToken.findUnique({
      where: { tokenHash },
    });
    if (!record || record.usedAt || record.expiresAt <= now) {
      throw new UnauthorizedError(
        "INVALID_VERIFICATION_TOKEN",
        "Verification token is invalid or has expired",
      );
    }

    const updatedToken = await tx.emailVerificationToken.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: now },
    });
    if (updatedToken.count !== 1) {
      throw new ConflictError("TOKEN_ALREADY_USED", "Verification token already used");
    }

    const user = await tx.user.update({
      where: { id: record.userId },
      data: {
        status: "ACTIVE",
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: user.organizationId,
        actorId: user.id,
        action: "EMAIL_VERIFIED",
        targetType: "User",
        targetId: user.id,
      },
    });

    return user.id;
  });

  await invalidateUserAuthz(userId);
  return { verified: true as const };
}
