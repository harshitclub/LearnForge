import {
  withSuperAdminBypassTx,
  withTenantTx,
  type TxClient,
} from "../../infra/prisma.js";
import { createPresignedGetUrl } from "../../infra/storage.js";
import { ConflictError, NotFoundError } from "../../shared/errors/AppError.js";
import { writeOutboxEvent } from "../../shared/outbox/outbox.js";
import type { AuthenticatedActor } from "../../shared/plugins/tenant.js";

export async function listLearnerCertificates(actor: AuthenticatedActor) {
  const certs = await withTenantTx(actor.organizationId, (tx) =>
    tx.certificate.findMany({
      where: {
        organizationId: actor.organizationId,
        userId: actor.userId,
      },
      orderBy: { createdAt: "desc" },
    }),
  );

  return Promise.all(
    certs.map(async (c) => {
      const snap = (c.snapshot ?? {}) as Record<string, unknown>;
      const downloadUrl =
        c.status === "ISSUED" && c.pdfObjectKey
          ? await createPresignedGetUrl({
              key: c.pdfObjectKey,
              expiresInSeconds: 900,
              responseContentDisposition: `attachment; filename="${c.verificationCode}.pdf"`,
            })
          : null;
      return {
        id: c.id,
        verificationCode: c.verificationCode,
        status: c.status,
        recipientName: String(snap.recipientName ?? ""),
        organizationName: String(snap.organizationName ?? ""),
        courseTitle: String(snap.courseTitle ?? ""),
        scorePercent: Number(snap.scorePercent ?? 0),
        issuedAt: c.issuedAt?.toISOString() ?? null,
        downloadUrl,
      };
    }),
  );
}

export async function listAdminCertificates(actor: AuthenticatedActor) {
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(actor.organizationId, fn);

  const certs = await runInTx((tx) =>
    tx.certificate.findMany({
      where:
        actor.role === "SUPER_ADMIN"
          ? {}
          : { organizationId: actor.organizationId },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  );

  return certs.map((c) => {
    const snap = (c.snapshot ?? {}) as Record<string, unknown>;
    return {
      id: c.id,
      organizationId: c.organizationId,
      verificationCode: c.verificationCode,
      status: c.status,
      recipientName: String(snap.recipientName ?? ""),
      organizationName: String(snap.organizationName ?? ""),
      courseTitle: String(snap.courseTitle ?? ""),
      scorePercent: Number(snap.scorePercent ?? 0),
      regenerationCount: c.regenerationCount,
      issuedAt: c.issuedAt?.toISOString() ?? null,
    };
  });
}

export async function regenerateCertificate(
  actor: AuthenticatedActor,
  certificateId: string,
  input: { recipientName: string; reason?: string },
) {
  const runInTx = <T>(fn: (tx: TxClient) => Promise<T>) =>
    actor.role === "SUPER_ADMIN"
      ? withSuperAdminBypassTx(fn)
      : withTenantTx(actor.organizationId, fn);

  return runInTx(async (tx) => {
    const cert = await tx.certificate.findFirst({
      where:
        actor.role === "SUPER_ADMIN"
          ? { id: certificateId }
          : { id: certificateId, organizationId: actor.organizationId },
    });
    if (!cert) {
      throw new NotFoundError("CERTIFICATE_NOT_FOUND", "Certificate not found");
    }
    if (cert.status === "REVOKED") {
      throw new ConflictError(
        "CERTIFICATE_REVOKED",
        "Revoked certificates cannot be regenerated",
      );
    }

    const oldSnap = (cert.snapshot ?? {}) as Record<string, unknown>;
    const newSnap = {
      ...oldSnap,
      recipientName: input.recipientName,
    };

    const updated = await tx.certificate.update({
      where: { id: cert.id },
      data: {
        status: "PENDING_GENERATION",
        snapshot: newSnap,
        regenerationCount: { increment: 1 },
        generationLeaseExp: null,
      },
    });

    await writeOutboxEvent(tx, {
      organizationId: cert.organizationId,
      eventType: "GENERATE_CERTIFICATE_PDF",
      payload: {
        certificateId: cert.id,
        organizationId: cert.organizationId,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: cert.organizationId,
        actorId: actor.userId,
        action: "CERTIFICATE_REGENERATED",
        targetType: "Certificate",
        targetId: cert.id,
        metadata: {
          verificationCode: cert.verificationCode,
          previousRecipientName: String(oldSnap.recipientName ?? ""),
          newRecipientName: input.recipientName,
          reason: input.reason ?? null,
          regenerationCount: updated.regenerationCount,
        },
      },
    });

    return {
      id: updated.id,
      verificationCode: updated.verificationCode,
      status: updated.status,
      recipientName: input.recipientName,
      regenerationCount: updated.regenerationCount,
    };
  });
}

export async function revokeCertificate(
  actor: AuthenticatedActor,
  certificateId: string,
  reason: string,
) {
  return withSuperAdminBypassTx(async (tx) => {
    const cert = await tx.certificate.findUnique({ where: { id: certificateId } });
    if (!cert) {
      throw new NotFoundError("CERTIFICATE_NOT_FOUND", "Certificate not found");
    }

    const now = new Date();
    const updated = await tx.certificate.update({
      where: { id: cert.id },
      data: {
        status: "REVOKED",
        revokedAt: now,
        revokedReason: reason,
        generationLeaseExp: null,
      },
    });

    await tx.auditLog.create({
      data: {
        organizationId: cert.organizationId,
        actorId: actor.userId,
        action: "CERTIFICATE_REVOKED",
        targetType: "Certificate",
        targetId: cert.id,
        metadata: { verificationCode: cert.verificationCode, reason },
      },
    });

    return {
      id: updated.id,
      verificationCode: updated.verificationCode,
      status: updated.status,
      revokedAt: updated.revokedAt!.toISOString(),
    };
  });
}

export async function verifyCertificatePublic(code: string) {
  const cert = await withSuperAdminBypassTx((tx) =>
    tx.certificate.findUnique({
      where: { verificationCode: code },
    }),
  );

  if (!cert) {
    throw new NotFoundError("CERTIFICATE_NOT_FOUND", "Certificate not found");
  }

  const snap = (cert.snapshot ?? {}) as Record<string, unknown>;
  return {
    verificationCode: cert.verificationCode,
    status: cert.status,
    recipientName: String(snap.recipientName ?? ""),
    organizationName: String(snap.organizationName ?? ""),
    courseTitle: String(snap.courseTitle ?? ""),
    issuedAt: cert.issuedAt?.toISOString() ?? null,
    revokedAt: cert.revokedAt?.toISOString() ?? null,
  };
}
