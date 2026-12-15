import { sha256Hex } from "../../infra/crypto.js";
import { getPrisma, type TxClient } from "../../infra/prisma.js";
import { ConflictError } from "../errors/AppError.js";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Executes a mutation and persists its IdempotencyRecord inside a SINGLE
 * PostgreSQL transaction so a committed mutation can never lose its
 * idempotency record on failure.
 */
export async function runWithIdempotencyTx<T>(params: {
  idempotencyKey?: string;
  userId: string;
  organizationId: string | null;
  method: string;
  path: string;
  requestBody: unknown;
  statusCode: number;
  bypassRls?: boolean;
  fn: (tx: TxClient) => Promise<T>;
}): Promise<{ statusCode: number; body: T; replayed: boolean }> {
  const prisma = getPrisma();
  const requestHash = sha256Hex(JSON.stringify(params.requestBody ?? null));

  return prisma.$transaction(async (tx) => {
    if (params.bypassRls) {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    } else if (params.organizationId) {
      await tx.$executeRaw`SELECT set_config('app.current_org_id', ${params.organizationId}, true)`;
    }

    if (!params.idempotencyKey) {
      const body = await params.fn(tx);
      return { statusCode: params.statusCode, body, replayed: false };
    }

    const existingRows = await tx.$queryRaw<
      Array<{
        request_hash: string;
        status_code: number | null;
        response_body: unknown;
      }>
    >`
      SELECT request_hash, status_code, response_body
      FROM "IdempotencyRecord"
      WHERE user_id = ${params.userId}::uuid
        AND method = ${params.method}
        AND path = ${params.path}
        AND idempotency_key = ${params.idempotencyKey}
      FOR UPDATE
    `;

    const existing = existingRows[0];
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new ConflictError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key reused with different request payload",
        );
      }
      if (existing.status_code !== null && existing.response_body !== null) {
        return {
          statusCode: existing.status_code,
          body: existing.response_body as T,
          replayed: true,
        };
      }
    }

    const body = await params.fn(tx);

    await tx.idempotencyRecord.upsert({
      where: {
        userId_method_path_idempotencyKey: {
          userId: params.userId,
          method: params.method,
          path: params.path,
          idempotencyKey: params.idempotencyKey,
        },
      },
      create: {
        organizationId: params.organizationId,
        userId: params.userId,
        idempotencyKey: params.idempotencyKey,
        method: params.method,
        path: params.path,
        requestHash,
        statusCode: params.statusCode,
        responseBody: body as object,
        expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
      },
      update: {
        statusCode: params.statusCode,
        responseBody: body as object,
      },
    });

    return { statusCode: params.statusCode, body, replayed: false };
  });
}
