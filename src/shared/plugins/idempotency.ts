import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../infra/crypto.js";
import { getPrisma, type TxClient } from "../../infra/prisma.js";
import { ConflictError } from "../errors/AppError.js";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Reserves the unique IdempotencyRecord BEFORE executing the business mutation
 * inside a single PostgreSQL transaction. Concurrent requests with the same
 * key block on `FOR UPDATE` until the winner commits or rolls back.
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

    const recordId = randomUUID();
    const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_MS);

    // Reserve the key atomically before executing the business mutation
    const inserted = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "IdempotencyRecord" (
        id, organization_id, user_id, idempotency_key, method, path, request_hash, expires_at
      )
      VALUES (
        ${recordId}::uuid,
        ${params.organizationId}::uuid,
        ${params.userId}::uuid,
        ${params.idempotencyKey},
        ${params.method},
        ${params.path},
        ${requestHash},
        ${expiresAt}
      )
      ON CONFLICT (user_id, method, path, idempotency_key) DO NOTHING
      RETURNING id
    `;

    if (inserted.length === 0) {
      // Another request already inserted or completed this key; lock & inspect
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
      if (!existing || existing.request_hash !== requestHash) {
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
      throw new ConflictError(
        "IDEMPOTENCY_IN_PROGRESS",
        "A request with this Idempotency-Key is already in progress",
      );
    }

    const body = await params.fn(tx);

    await tx.idempotencyRecord.update({
      where: { id: recordId },
      data: {
        statusCode: params.statusCode,
        responseBody: body as object,
      },
    });

    return { statusCode: params.statusCode, body, replayed: false };
  });
}
