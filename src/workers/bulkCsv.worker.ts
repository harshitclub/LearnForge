import { mapInvitation } from "../modules/teams/directory.js";
import { AppError } from "../shared/errors/AppError.js";
import { parse } from "csv-parse/sync";
import { UnrecoverableError, Worker, type Job } from "bullmq";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client.js";
import { normalizeEmail } from "../infra/crypto.js";
import { getRedisQueue } from "../infra/redisQueue.js";
import { getStorageObjectText } from "../infra/storage.js";
import { inviteUserInTx } from "../modules/users/users.service.js";
import { BULK_CSV_QUEUE_NAME } from "../shared/outbox/dispatcher.js";

export interface BulkCsvJobData {
  outboxEventId: string;
  organizationId: string;
  eventType: "PROCESS_BULK_CSV_IMPORT";
  payload: {
    bulkImportJobId: string;
    organizationId: string;
    r2ObjectKey: string;
    actorId: string;
  };
}

const emailValidator = z.string().trim().email();

export async function processBulkCsvJob(
  prisma: PrismaClient,
  job: Job<BulkCsvJobData>,
  csvOverride?: string,
) {
  try {
    await importRows(prisma, job, csvOverride);
  } catch (err) {
    const id = job.data.payload?.bulkImportJobId;
    if (
      id &&
      (err instanceof UnrecoverableError ||
        (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1))
    ) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls','true',true)`;
        await tx.bulkImportJob.updateMany({
          where: { id, status: { in: ["PENDING", "PROCESSING"] } },
          data: { status: "FAILED" },
        });
      });
    }
    throw err;
  }
}
async function importRows(
  prisma: PrismaClient,
  job: Job<BulkCsvJobData>,
  csvOverride?: string,
): Promise<void> {
  const bulkImportJobId = job.data.payload?.bulkImportJobId;
  if (!bulkImportJobId) {
    throw new UnrecoverableError("Missing bulkImportJobId in job payload");
  }

  // Verify persisted BulkImportJob & authorized creator from PostgreSQL
  const verified = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;

    const jobRecord = await tx.bulkImportJob.findUnique({
      where: { id: bulkImportJobId },
    });
    if (!jobRecord) {
      throw new UnrecoverableError("BulkImportJob record not found");
    }

    const creator = await tx.user.findUnique({
      where: { id: jobRecord.createdById },
      select: { id: true, role: true, organizationId: true, status: true },
    });
    const isAuthorized =
      creator &&
      creator.status === "ACTIVE" &&
      (creator.role === "SUPER_ADMIN" ||
        (creator.role === "CLIENT_ADMIN" &&
          creator.organizationId === jobRecord.organizationId));

    if (!isAuthorized) {
      throw new UnrecoverableError(
        "BulkImportJob creator is missing, inactive, or unauthorized for organization",
      );
    }

    await tx.bulkImportJob.update({
      where: { id: jobRecord.id },
      data: { status: "PROCESSING" },
    });

    const existingRows = await tx.bulkImportRow.findMany({
      where: { jobId: jobRecord.id },
      select: { rowNumber: true },
    });

    return {
      organizationId: jobRecord.organizationId,
      r2ObjectKey: jobRecord.r2ObjectKey,
      actor: {
        userId: creator.id,
        organizationId: creator.organizationId,
        role: creator.role,
      },
      processedRowNumbers: new Set(existingRows.map((r) => r.rowNumber)),
    };
  });

  const rawCsv =
    csvOverride ?? (await getStorageObjectText(verified.r2ObjectKey));
  let records: Record<string, string>[];
  try {
    records = parse(rawCsv, {
      columns: (headers: string[]) =>
        headers.map((h) => h.trim().toLowerCase()),
      skip_empty_lines: true,
      trim: true,
      bom: true,
    });
    if (!records.length || !("email" in records[0]! || "Email" in records[0]!))
      throw Error();
  } catch {
    throw new UnrecoverableError("Invalid CSV or missing email column");
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    await tx.bulkImportJob.update({
      where: { id: bulkImportJobId },
      data: { totalRows: records.length },
    });
  });
  for (let idx = 0; idx < records.length; idx++) {
    const rowNumber = idx + 1;
    // Resume safely: skip rows already persisted on a prior attempt
    if (verified.processedRowNumbers.has(rowNumber)) {
      continue;
    }

    const rawEmail = records[idx]?.email ?? records[idx]?.Email ?? "";
    const email = normalizeEmail(rawEmail);

    try {
      const parsedEmail = emailValidator.safeParse(email);
      if (!parsedEmail.success) {
        throw new AppError(400, "INVALID_EMAIL", "Invalid email format");
      }

      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;

        const existingRow = await tx.bulkImportRow.findUnique({
          where: { jobId_rowNumber: { jobId: bulkImportJobId, rowNumber } },
          select: { id: true },
        });
        if (existingRow) return;

        const invite = await inviteUserInTx(tx, verified.actor, {
          email: parsedEmail.data,
          role: "EMPLOYEE",
          organizationId: verified.organizationId,
        });

        await mapInvitation(
          tx,
          verified.organizationId,
          invite.id,
          records[idx]!,
        );
        await tx.bulkImportRow.create({
          data: {
            jobId: bulkImportJobId,
            rowNumber,
            email: parsedEmail.data,
            status: "INVITED",
          },
        });
        await tx.bulkImportJob.update({
          where: { id: bulkImportJobId },
          data: { processedRows: { increment: 1 } },
        });
      });
    } catch (err) {
      if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
      const message = err.message;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
        const saved = await tx.bulkImportRow.createMany({
          skipDuplicates: true,
          data: {
            jobId: bulkImportJobId,
            rowNumber,
            email: email || `(row ${rowNumber})`,
            status: "FAILED",
            error: message.slice(0, 500),
          },
        });
        if (saved.count)
          await tx.bulkImportJob.update({
            where: { id: bulkImportJobId },
            data: { failedRows: { increment: 1 } },
          });
      });
    }
  }

  // Derive final counts from persisted BulkImportRow records
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    const [invitedCount, failedCount] = await Promise.all([
      tx.bulkImportRow.count({
        where: { jobId: bulkImportJobId, status: "INVITED" },
      }),
      tx.bulkImportRow.count({
        where: { jobId: bulkImportJobId, status: "FAILED" },
      }),
    ]);

    await tx.bulkImportJob.update({
      where: { id: bulkImportJobId },
      data: {
        totalRows: records.length,
        processedRows: invitedCount,
        failedRows: failedCount,
        status: failedCount > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED",
      },
    });
  });
}

export function createBulkCsvWorker(
  prisma: PrismaClient,
): Worker<BulkCsvJobData> {
  return new Worker<BulkCsvJobData>(
    BULK_CSV_QUEUE_NAME,
    async (job) => processBulkCsvJob(prisma, job),
    {
      connection: getRedisQueue() as never,
      concurrency: 1,
    },
  );
}
