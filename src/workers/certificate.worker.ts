import { UnrecoverableError, Worker, type Job } from "bullmq";
import { writeOutboxEvent } from "../shared/outbox/outbox.js";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import type { PrismaClient } from "../generated/prisma/client.js";
import { getEnv } from "../infra/env.js";
import { getRedisQueue } from "../infra/redisQueue.js";
import { putStorageObject } from "../infra/storage.js";
import { CERTIFICATE_QUEUE_NAME } from "../shared/outbox/dispatcher.js";

export interface CertificateJobData {
  outboxEventId: string;
  organizationId: string;
  eventType: "GENERATE_CERTIFICATE_PDF";
  payload: {
    certificateId: string;
    regenerationCount?: number;
    organizationId: string;
  };
}

interface CertificateSnapshot {
  recipientName?: string;
  organizationName?: string;
  courseTitle?: string;
  scorePercent?: number | null;
  issuedDate?: string;
}

async function renderCertificatePdfBuffer(params: {
  verificationCode: string;
  verifyUrl: string;
  snapshot: CertificateSnapshot;
}): Promise<Buffer> {
  const qrBuffer = await QRCode.toBuffer(params.verifyUrl, {
    width: 140,
    margin: 1,
  });

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      layout: "landscape",
      margin: 48,
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // Border frame
    doc
      .rect(24, 24, doc.page.width - 48, doc.page.height - 48)
      .lineWidth(2)
      .stroke("#4F46E5");

    doc
      .fontSize(14)
      .fillColor("#4F46E5")
      .text("LEARNFORGE ENTERPRISE LMS", { align: "center" });

    doc.moveDown(0.8);
    doc
      .fontSize(30)
      .fillColor("#111827")
      .text("Certificate of Completion", { align: "center" });

    doc.moveDown(1);
    doc
      .fontSize(13)
      .fillColor("#64748B")
      .text("This certifies that", { align: "center" });

    doc.moveDown(0.4);
    doc
      .fontSize(26)
      .fillColor("#111827")
      .text(params.snapshot.recipientName ?? "Learner", { align: "center" });

    doc.moveDown(0.5);
    doc
      .fontSize(13)
      .fillColor("#475569")
      .text(
        `of ${params.snapshot.organizationName ?? "Organization"} has successfully completed`,
        {
          align: "center",
        },
      );

    doc.moveDown(0.5);
    doc
      .fontSize(20)
      .fillColor("#4338CA")
      .text(params.snapshot.courseTitle ?? "Course", { align: "center" });

    doc.moveDown(0.8);
    doc
      .fontSize(12)
      .fillColor("#334155")
      .text(
        `${params.snapshot.scorePercent == null ? "Video course completed" : "Assessment Score: " + params.snapshot.scorePercent + "%"}   |   Verification Code: ${params.verificationCode}`,
        { align: "center" },
      );

    doc.image(qrBuffer, doc.page.width - 150, doc.page.height - 150, {
      width: 96,
      height: 96,
    });

    doc.end();
  });
}

export async function processCertificateJob(
  prisma: PrismaClient,
  job: Job<CertificateJobData>,
): Promise<{ status: string; pdfObjectKey?: string }> {
  const certificateId = job.data.payload?.certificateId;
  if (!certificateId) {
    throw new UnrecoverableError("Missing certificateId in payload");
  }

  const now = new Date();
  const leaseExp = new Date(now.getTime() + 60_000);

  // Atomic lease claim excluding REVOKED certificates
  const claimed = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;

    const updated = await tx.certificate.updateMany({
      where: {
        id: certificateId,
        regenerationCount: job.data.payload.regenerationCount ?? 0,
        status: { in: ["PENDING_GENERATION", "GENERATING", "FAILED"] },
        OR: [
          { generationLeaseExp: null },
          { generationLeaseExp: { lte: now } },
        ],
      },
      data: {
        status: "GENERATING",
        generationClaimedAt: now,
        generationLeaseExp: leaseExp,
      },
    });

    if (updated.count === 0) {
      return null;
    }

    return tx.certificate.findUnique({ where: { id: certificateId } });
  });

  if (!claimed) {
    const existing = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      return tx.certificate.findUnique({
        where: { id: certificateId },
        select: { status: true, pdfObjectKey: true },
      });
    });
    return {
      status: existing?.status ?? "SKIPPED",
      pdfObjectKey: existing?.pdfObjectKey ?? undefined,
    };
  }

  const owner = {
    id: claimed.id,
    status: "GENERATING" as const,
    regenerationCount: claimed.regenerationCount,
    generationClaimedAt: now,
    generationLeaseExp: leaseExp,
  };
  try {
    const env = getEnv();
    const verifyUrl = `${env.FRONTEND_ORIGIN}/verify/${encodeURIComponent(claimed.verificationCode)}`;
    const pdfBuffer = await renderCertificatePdfBuffer({
      verificationCode: claimed.verificationCode,
      verifyUrl,
      snapshot: (claimed.snapshot ?? {}) as CertificateSnapshot,
    });

    const pdfObjectKey = `certificates/${claimed.organizationId}/${claimed.id}/v${claimed.regenerationCount + 1}.pdf`;
    await putStorageObject({
      key: pdfObjectKey,
      body: pdfBuffer,
      contentType: "application/pdf",
    });

    // Never restore a certificate that was revoked while PDF generation was running
    const finalized = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      const res = await tx.certificate.updateMany({
        where: owner,
        data: {
          status: "ISSUED",
          pdfObjectKey,
          issuedAt: claimed.issuedAt ?? new Date(),
          generationLeaseExp: null,
        },
      });
      if (res.count) {
        const user = await tx.user.findUniqueOrThrow({
          where: { id: claimed.userId },
          select: { email: true },
        });
        await writeOutboxEvent(tx, {
          organizationId: claimed.organizationId,
          eventType: "SEND_CERTIFICATE_EMAIL",
          payload: {
            recipientEmail: user.email,
            verificationCode: claimed.verificationCode,
          },
        });
      }
      return res.count;
    });

    return {
      status: finalized === 1 ? "ISSUED" : "SKIPPED",
      pdfObjectKey: finalized === 1 ? pdfObjectKey : undefined,
    };
  } catch (error) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls','true',true)`;
      await tx.certificate.updateMany({
        where: owner,
        data: {
          status:
            (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1)
              ? "FAILED"
              : "PENDING_GENERATION",
          generationLeaseExp: null,
        },
      });
    });
    throw error;
  }
}

// Requeue abandoned claims even when BullMQ has already acknowledged a duplicate.
export async function recoverCertificateLeases(prisma: PrismaClient) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls','true',true)`;
    const now = new Date();
    const expired = await tx.certificate.findMany({
      where: { status: "GENERATING", generationLeaseExp: { lte: now } },
      take: 50,
      select: { id: true, organizationId: true, regenerationCount: true },
    });
    for (const cert of expired) {
      const reset = await tx.certificate.updateMany({
        where: {
          id: cert.id,
          regenerationCount: cert.regenerationCount,
          status: "GENERATING",
          generationLeaseExp: { lte: now },
        },
        data: { generationLeaseExp: null, status: "PENDING_GENERATION" },
      });
      if (reset.count)
        await writeOutboxEvent(tx, {
          organizationId: cert.organizationId,
          eventType: "GENERATE_CERTIFICATE_PDF",
          payload: {
            certificateId: cert.id,
            organizationId: cert.organizationId,
            regenerationCount: cert.regenerationCount,
          },
        });
    }
  });
}

export function createCertificateWorker(
  prisma: PrismaClient,
): Worker<CertificateJobData> {
  return new Worker<CertificateJobData>(
    CERTIFICATE_QUEUE_NAME,
    async (job) => processCertificateJob(prisma, job),
    {
      connection: getRedisQueue() as never,
      concurrency: 2,
    },
  );
}
