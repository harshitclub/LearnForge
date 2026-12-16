import { randomUUID } from "node:crypto";
import {
  encryptSensitiveText,
  generateRandomToken,
  normalizeEmail,
  sha256Hex,
} from "../../infra/crypto.js";
import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import { putStorageObject } from "../../infra/storage.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/AppError.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";
import {
  resolveTenantContext,
  type AuthenticatedActor,
} from "../../shared/plugins/tenant.js";
import { invalidateUserAuthz } from "../auth/authzCache.js";
import { lockOrgAndCheckSeats } from "../organizations/seatAllocator.js";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function inviteUserInTx(
  tx: TxClient,
  actor: AuthenticatedActor,
  input: {
    email: string;
    role: "CLIENT_ADMIN" | "EMPLOYEE";
    organizationId?: string;
  },
) {
  if (actor.role === "CLIENT_ADMIN" && input.role !== "EMPLOYEE") {
    throw new ForbiddenError(
      "ROLE_ESCALATION_DENIED",
      "CLIENT_ADMIN can only invite EMPLOYEE accounts",
    );
  }

  const targetOrgId = resolveTenantContext(actor, input.organizationId);
  const email = normalizeEmail(input.email);
  const rawToken = generateRandomToken(32);
  const tokenHash = sha256Hex(rawToken);

  const seatsRequested = input.role === "EMPLOYEE" ? 1 : 0;
  await lockOrgAndCheckSeats(tx, targetOrgId, seatsRequested);

  const existingUser = await tx.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (existingUser) {
    throw new ConflictError(
      "EMAIL_ALREADY_REGISTERED",
      "A user with this email already exists",
    );
  }

  // Expire any stale PENDING invitations for this email before checking/creating replacement
  await tx.invitation.updateMany({
    where: {
      organizationId: targetOrgId,
      email,
      status: "PENDING",
      expiresAt: { lte: new Date() },
    },
    data: { status: "EXPIRED" },
  });

  const existingInvite = await tx.invitation.findFirst({
    where: {
      organizationId: targetOrgId,
      email,
      status: "PENDING",
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (existingInvite) {
    throw new ConflictError(
      "INVITE_ALREADY_PENDING",
      "An active invitation already exists for this email",
    );
  }

  const org = await tx.organization.findUnique({
    where: { id: targetOrgId },
    select: { name: true },
  });

  const invitation = await tx.invitation.create({
    data: {
      organizationId: targetOrgId,
      email,
      role: input.role,
      tokenHash,
      status: "PENDING",
      invitedById: actor.userId,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    },
  });

  await writeOutboxEvent(tx, {
    organizationId: targetOrgId,
    eventType: "SEND_INVITE_EMAIL",
    payload: {
      invitationId: invitation.id,
      recipientEmail: email,
      role: input.role,
      organizationName: org?.name ?? "Organization",
      encryptedToken: encryptSensitiveText(rawToken),
    },
  });

  await tx.auditLog.create({
    data: {
      organizationId: targetOrgId,
      actorId: actor.userId,
      action: "USER_INVITED",
      targetType: "Invitation",
      targetId: invitation.id,
      metadata: { email, role: input.role },
    },
  });

  return {
    id: invitation.id,
    organizationId: invitation.organizationId,
    email: invitation.email,
    role: invitation.role as "CLIENT_ADMIN" | "EMPLOYEE",
    status: invitation.status,
    expiresAt: invitation.expiresAt.toISOString(),
  };
}

export async function updateUserStatus(
  actor: AuthenticatedActor,
  targetUserId: string,
  input: { status: "ACTIVE" | "DISABLED"; organizationId?: string },
) {
  const targetOrgId = resolveTenantContext(actor, input.organizationId);

  const runner =
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx
      : <T>(fn: Parameters<typeof withTenantTx<T>>[1]) =>
          withTenantTx(targetOrgId, fn);

  const updated = await runner(async (tx) => {
    const user = await tx.user.findFirst({
      where: { id: targetUserId, organizationId: targetOrgId },
      select: { id: true, role: true, status: true },
    });
    if (!user) {
      throw new NotFoundError("USER_NOT_FOUND", "User not found");
    }

    if (
      actor.role === "CLIENT_ADMIN" &&
      user.role !== "EMPLOYEE"
    ) {
      throw new ForbiddenError(
        "INSUFFICIENT_ROLE",
        "CLIENT_ADMIN can only manage EMPLOYEE accounts",
      );
    }

    if (
      input.status === "ACTIVE" &&
      user.status === "PENDING_VERIFICATION"
    ) {
      throw new ConflictError(
        "EMAIL_NOT_VERIFIED",
        "Cannot activate an unverified user account",
      );
    }

    if (
      input.status === "ACTIVE" &&
      user.status === "DISABLED" &&
      user.role === "EMPLOYEE"
    ) {
      await lockOrgAndCheckSeats(tx, targetOrgId, 1);
    }

    const res = await tx.user.update({
      where: { id: targetUserId },
      data: {
        status: input.status,
        disabledAt: input.status === "DISABLED" ? new Date() : null,
        tokenVersion: { increment: 1 },
      },
      select: { id: true, organizationId: true, status: true, role: true },
    });

    if (input.status === "DISABLED") {
      await tx.refreshToken.updateMany({
        where: { userId: targetUserId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    await tx.auditLog.create({
      data: {
        organizationId: targetOrgId,
        actorId: actor.userId,
        action:
          input.status === "DISABLED" ? "USER_DISABLED" : "USER_REACTIVATED",
        targetType: "User",
        targetId: targetUserId,
      },
    });

    return res;
  });

  await invalidateUserAuthz(targetUserId);
  return updated;
}

export async function createBulkCsvImportJob(
  actor: AuthenticatedActor,
  input: {
    organizationId?: string;
    fileName: string;
    csvContent: string;
  },
) {
  const targetOrgId = resolveTenantContext(actor, input.organizationId);
  const jobId = randomUUID();
  const safeFile = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const r2ObjectKey = `imports/${targetOrgId}/${jobId}-${safeFile}`;

  await putStorageObject({
    key: r2ObjectKey,
    body: input.csvContent,
    contentType: "text/csv",
  });

  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

  const job = await runInTx(async (tx) => {
    const created = await tx.bulkImportJob.create({
      data: {
        id: jobId,
        organizationId: targetOrgId,
        createdById: actor.userId,
        r2ObjectKey,
        status: "PENDING",
      },
    });

    await writeOutboxEvent(tx, {
      organizationId: targetOrgId,
      eventType: "PROCESS_BULK_CSV_IMPORT",
      payload: {
        bulkImportJobId: created.id,
        organizationId: targetOrgId,
        r2ObjectKey,
        actorId: actor.userId,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: targetOrgId,
        actorId: actor.userId,
        action: "BULK_CSV_IMPORT_QUEUED",
        targetType: "BulkImportJob",
        targetId: created.id,
        metadata: { fileName: input.fileName, r2ObjectKey },
      },
    });

    return created;
  });

  return {
    id: job.id,
    organizationId: job.organizationId,
    status: job.status,
    r2ObjectKey: job.r2ObjectKey,
    createdAt: job.createdAt.toISOString(),
  };
}

export async function getBulkCsvImportJob(
  actor: AuthenticatedActor,
  jobId: string,
  organizationIdInput?: string,
) {
  const targetOrgId = resolveTenantContext(actor, organizationIdInput);
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(targetOrgId, fn);

  const job = await runInTx((tx) =>
    tx.bulkImportJob.findFirst({
      where: { id: jobId, organizationId: targetOrgId },
      include: {
        rows: { orderBy: { rowNumber: "asc" } },
      },
    }),
  );

  if (!job) {
    throw new NotFoundError("BULK_IMPORT_NOT_FOUND", "Bulk import job not found");
  }

  return {
    id: job.id,
    organizationId: job.organizationId,
    status: job.status,
    totalRows: job.totalRows,
    processedRows: job.processedRows,
    failedRows: job.failedRows,
    createdAt: job.createdAt.toISOString(),
    rows: job.rows.map((r) => ({
      rowNumber: r.rowNumber,
      email: r.email,
      status: r.status,
      error: r.error,
    })),
  };
}
