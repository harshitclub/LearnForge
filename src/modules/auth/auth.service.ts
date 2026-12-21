import { applyInvitation } from "../teams/directory.js";
import { lockAccount } from "./session.js";
import { brandOf, brandingFields } from "../organizations/branding.js";
import { randomUUID } from "node:crypto";
import {
  encryptSensitiveText,
  generateRandomToken,
  hashPassword,
  normalizeEmail,
  sha256Hex,
  signAccessJwt,
  verifyPassword,
} from "../../infra/crypto.js";
import {
  type TxClient,
  withTenantTx,
  withSuperAdminBypassTx,
} from "../../infra/prisma.js";
import {
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
} from "../../shared/errors/AppError.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";
import {
  lockActiveOrg,
  checkSeats,
  lockOrgAndCheckSeats,
} from "../organizations/seatAllocator.js";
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
  device: string;
}) {
  const rawRefreshToken = generateRandomToken(48);
  const tokenHash = sha256Hex(rawRefreshToken);
  const familyId = randomUUID();

  await withSuperAdminBypassTx(async (tx) => {
    if ((await lockAccount(tx, params.userId)) !== params.tokenVersion)
      throw new UnauthorizedError("TOKEN_REVOKED", "Sign in again.");
    await tx.refreshToken.create({
      data: {
        userId: params.userId,
        familyId,
        device: params.device,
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
    sid: familyId,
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

export async function loginUser(
  emailInput: string,
  password: string,
  device = "Unknown browser",
) {
  const email = normalizeEmail(emailInput);

  const user = await withSuperAdminBypassTx(async (tx) => {
    return tx.user.findUnique({
      where: { email },
      include: { organization: { select: { status: true } } },
    });
  });

  if (!user) {
    throw new UnauthorizedError(
      "INVALID_CREDENTIALS",
      "Invalid email or password",
    );
  }

  const valid = await verifyPassword(user.passwordHash, password);
  if (!valid) {
    throw new UnauthorizedError(
      "INVALID_CREDENTIALS",
      "Invalid email or password",
    );
  }

  if (user.status !== "ACTIVE") {
    throw new ForbiddenError("USER_INACTIVE", "User account is not active");
  }

  if (user.organization.status !== "ACTIVE") {
    throw new ForbiddenError("ORG_SUSPENDED", "Organization is suspended");
  }

  return issueSessionTokens({
    userId: user.id,
    organizationId: user.organizationId,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    tokenVersion: user.tokenVersion,
    device,
  });
}

export async function rotateRefreshToken(rawToken: string) {
  const tokenHash = sha256Hex(rawToken);

  const result = await withSuperAdminBypassTx(async (tx) => {
    const owner = await tx.refreshToken.findUnique({
      where: { tokenHash },
      select: { userId: true },
    });
    if (!owner)
      throw new UnauthorizedError(
        "INVALID_REFRESH_TOKEN",
        "Invalid refresh token",
      );
    await lockAccount(tx, owner.userId);
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        user_id: string;
        family_id: string;
        device: string;
        used_at: Date | null;
        revoked_at: Date | null;
        expires_at: Date;
      }>
    >`
      SELECT id, user_id, family_id, device, used_at, revoked_at, expires_at
      FROM "RefreshToken"
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;

    const existing = rows[0];
    if (!existing) {
      throw new UnauthorizedError(
        "INVALID_REFRESH_TOKEN",
        "Invalid refresh token",
      );
    }

    if (existing.revoked_at || existing.expires_at < new Date()) {
      throw new UnauthorizedError(
        "REFRESH_TOKEN_EXPIRED",
        "Refresh token expired or revoked",
      );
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

    if (
      !user ||
      user.status !== "ACTIVE" ||
      user.organization.status !== "ACTIVE"
    ) {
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
        device: existing.device,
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
      sid: existing.family_id,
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
    throw new ForbiddenError(
      "ACCOUNT_INACTIVE",
      "Account or organization inactive",
    );
  }

  return result;
}

export async function logoutRefreshToken(rawToken?: string) {
  if (!rawToken) return;
  const tokenHash = sha256Hex(rawToken);
  await withSuperAdminBypassTx(async (tx) => {
    const existing = await tx.refreshToken.findUnique({
      where: { tokenHash },
      select: { familyId: true, userId: true },
    });
    if (existing) {
      await lockAccount(tx, existing.userId);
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

    // Serialize reset issuance with verification of a replacement address.
    const current = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "User" WHERE id = ${user.id}::uuid AND email = ${email} AND status = 'ACTIVE' FOR UPDATE`;
    if (!current.length) return;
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
      throw new UnauthorizedError(
        "INVALID_RESET_TOKEN",
        "Invalid or expired reset token",
      );
    }

    await lockAccount(tx, record.userId);
    const claim = await tx.passwordResetToken.updateMany({
      where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });

    if (claim.count !== 1)
      throw new UnauthorizedError(
        "INVALID_RESET_TOKEN",
        "Invalid or expired reset token",
      );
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

export async function acceptInvite(
  input: {
    token: string;
    fullName: string;
    password: string;
  },
  device = "Unknown browser",
) {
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
      throw new ConflictError(
        "EMAIL_ALREADY_EXISTS",
        "Email is already registered",
      );
    }

    const claimed = await tx.invitation.updateMany({
      where: {
        id: invite.id,
        tokenHash,
        status: "PENDING",
        expiresAt: { gt: new Date() },
      },
      data: { status: "ACCEPTED", acceptedAt: now },
    });
    if (claimed.count !== 1) {
      throw new ConflictError(
        "INVITE_ALREADY_USED",
        "Invitation has already been accepted",
      );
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

    await applyInvitation(tx, user.id, invite);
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
    device,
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
    const org = await lockActiveOrg(tx, orgId);
    // Removal and signup serialize on the same organization lock.
    if (
      !(await tx.organizationDomain.findFirst({
        where: { organizationId: orgId, domain },
      }))
    ) {
      throw new ForbiddenError(
        "DOMAIN_NOT_ALLOWED",
        "Your email domain is not authorized for self-signup",
      );
    }
    const pendingInvite = await tx.invitation.findFirst({
      where: {
        organizationId: orgId,
        email,
        status: "PENDING",
        expiresAt: { gt: new Date() },
      },
      select: {
        id: true,
        role: true,
        organizationId: true,
        departmentId: true,
        teamId: true,
      },
    });

    // Lock Organization row; consume 1 seat only if no active EMPLOYEE invite exists
    const needsNewSeat = pendingInvite ? 0 : 1;
    await checkSeats(tx, org, needsNewSeat);

    const existingUser = await tx.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (existingUser) {
      throw new ConflictError(
        "EMAIL_ALREADY_EXISTS",
        "Email is already registered",
      );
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
        verificationRequired: true,
      },
    });

    if (pendingInvite) await applyInvitation(tx, user.id, pendingInvite);
    await enqueueVerification(tx, user, rawToken);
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

export async function enqueueVerification(
  tx: TxClient,
  user: { id: string; organizationId: string; email: string; fullName: string },
  rawToken: string,
  replacementEmail: string | null = null,
) {
  const { organizationId: orgId } = user;
  const email = replacementEmail ?? user.email;
  await tx.emailVerificationToken.create({
    data: {
      userId: user.id,
      tokenHash: sha256Hex(rawToken),
      replacementEmail,
      expiresAt: new Date(Date.now() + VERIFY_TTL_MS),
    },
  });

  await writeOutboxEvent(tx, {
    organizationId: orgId,
    eventType: "SEND_VERIFICATION_EMAIL",
    payload: {
      userId: user.id,
      recipientEmail: email,
      fullName: user.fullName,
      encryptedToken: encryptSensitiveText(rawToken),
    },
  });
}
export async function getProfile(actor: {
  organizationId: string;
  userId: string;
}) {
  const { organization, ...profile } = await withTenantTx(
    actor.organizationId,
    (tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: actor.userId },
        select: {
          id: true,
          organizationId: true,
          email: true,
          fullName: true,
          role: true,
          trainingAnnouncements: true,
          organization: { select: brandingFields },
        },
      }),
  );
  return {
    ...profile,
    branding: profile.role === "SUPER_ADMIN" ? null : brandOf(organization),
  };
}
export async function resendVerification(email: string) {
  await withSuperAdminBypassTx(async (tx) => {
    const user = await tx.user.findUnique({
      where: { email: normalizeEmail(email) },
    });
    if (user?.status !== "PENDING_VERIFICATION") return;
    await enqueueVerification(tx, user, generateRandomToken(32));
  });
  return { message: "If verification is pending, check your email." };
}
export async function cleanupPendingSignups() {
  return withSuperAdminBypassTx(async (tx) => {
    const cutoff = new Date(Date.now() - 7 * 86400000);
    const removed = await tx.$queryRaw<
      Array<{ id: string }>
    >`DELETE FROM "User" WHERE status = 'PENDING_VERIFICATION' AND created_at < ${cutoff} RETURNING id`;
    await tx.emailVerificationToken.deleteMany({
      where: {
        OR: [
          { userId: { in: removed.map((r) => r.id) } },
          { expiresAt: { lt: cutoff } },
        ],
      },
    });
    await tx.idempotencyRecord.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
  });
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
      throw new ConflictError(
        "TOKEN_ALREADY_USED",
        "Verification token already used",
      );
    }

    if (record.replacementEmail) {
      const changed = await tx.user
        .updateMany({
          where: {
            id: record.userId,
            status: "ACTIVE",
            role: { in: ["EMPLOYEE", "CLIENT_ADMIN"] },
          },
          data: {
            email: record.replacementEmail,
            tokenVersion: { increment: 1 },
          },
        })
        .catch((err: unknown) => {
          if (err instanceof Error && "code" in err && err.code === "P2002")
            throw new ConflictError(
              "EMAIL_ALREADY_REGISTERED",
              "Email address is already in use",
            );
          throw err;
        });
      if (!changed.count)
        throw new ConflictError(
          "ACCOUNT_CHANGED",
          "Account is no longer active",
        );
      const user = await tx.user.findUniqueOrThrow({
        where: { id: record.userId },
      });
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId,
          actorId: user.id,
          action: "EMAIL_CHANGE_VERIFIED",
          targetType: "User",
          targetId: user.id,
        },
      });
      return user.id;
    }

    const activated = await tx.user.updateMany({
      where: { id: record.userId, status: "PENDING_VERIFICATION" },
      data: { status: "ACTIVE", verificationRequired: false },
    });
    if (!activated.count)
      throw new ConflictError(
        "VERIFICATION_UNAVAILABLE",
        "Account is no longer pending verification",
      );
    const user = await tx.user.findUniqueOrThrow({
      where: { id: record.userId },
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
