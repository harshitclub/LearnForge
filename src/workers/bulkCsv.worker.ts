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
): Promise<void> {
  const { bulkImportJobId, organizationId, r2ObjectKey, actorId } = job.data.payload;
  if (!bulkImportJobId || !organizationId || !r2ObjectKey) {
    throw new UnrecoverableError("Invalid bulk CSV job payload");
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    await tx.bulkImportJob.update({
      where: { id: bulkImportJobId },
      data: { status: "PROCESSING" },
    });
  });

  const rawCsv = csvOverride ?? (await getStorageObjectText(r2ObjectKey));
  const records = parse(rawCsv, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  }) as Array<Record<string, string>>;

  let processedRows = 0;
  let failedRows = 0;

  for (let idx = 0; idx < records.length; idx++) {
    const rowNumber = idx + 1;
    const rawEmail = records[idx]?.email ?? records[idx]?.Email ?? "";
    const email = normalizeEmail(rawEmail);

    try {
      const parsedEmail = emailValidator.safeParse(email);
      if (!parsedEmail.success) {
        throw new Error("Invalid email format");
      }

      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;

        const existingRow = await tx.bulkImportRow.findUnique({
          where: { jobId_rowNumber: { jobId: bulkImportJobId, rowNumber } },
          select: { id: true },
        });
        if (existingRow) return;

        await inviteUserInTx(
          tx,
          {
            userId: actorId,
            organizationId,
            role: "SUPER_ADMIN",
          },
          {
            email: parsedEmail.data,
            role: "EMPLOYEE",
            organizationId,
          },
        );

        await tx.bulkImportRow.create({
          data: {
            jobId: bulkImportJobId,
            rowNumber,
            email: parsedEmail.data,
            status: "INVITED",
          },
        });
      });
      processedRows++;
    } catch (err) {
      failedRows++;
      const message = err instanceof Error ? err.message : "Failed to invite row";
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
        await tx.bulkImportRow.upsert({
          where: { jobId_rowNumber: { jobId: bulkImportJobId, rowNumber } },
          create: {
            jobId: bulkImportJobId,
            rowNumber,
            email: email || `(row ${rowNumber})`,
            status: "FAILED",
            error: message.slice(0, 500),
          },
          update: {},
        });
      });
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    await tx.bulkImportJob.update({
      where: { id: bulkImportJobId },
      data: {
        totalRows: records.length,
        processedRows,
        failedRows,
        status: failedRows > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED",
      },
    });
  });
}

export function createBulkCsvWorker(prisma: PrismaClient): Worker<BulkCsvJobData> {
  return new Worker<BulkCsvJobData>(
    BULK_CSV_QUEUE_NAME,
    async (job) => processBulkCsvJob(prisma, job),
    {
      connection: getRedisQueue() as never,
      concurrency: 1,
    },
  );
}
