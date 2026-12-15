import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { getEnv } from "./env.js";

let pool: Pool | null = null;
let prismaClient: PrismaClient | null = null;

export function getPrisma(overrideUrl?: string): PrismaClient {
  if (prismaClient) return prismaClient;
  const env = getEnv();
  pool = new Pool({
    connectionString: overrideUrl ?? env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 10_000,
  });
  const adapter = new PrismaPg(pool);
  prismaClient = new PrismaClient({ adapter });
  return prismaClient;
}

export function initWorkerPrisma(): PrismaClient {
  const env = getEnv();
  return getPrisma(env.WORKER_DATABASE_URL ?? env.DATABASE_URL);
}

export type TxClient = Prisma.TransactionClient;

/**
 * Runs a callback inside an interactive transaction with PostgreSQL
 * transaction-local RLS context (`app.current_org_id`).
 */
export async function withTenantTx<T>(
  organizationId: string,
  fn: (tx: TxClient) => Promise<T>,
): Promise<T> {
  const prisma = getPrisma();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_org_id', ${organizationId}, true)`;
    return fn(tx);
  });
}

/**
 * Runs an explicitly audited SUPER_ADMIN cross-tenant transaction
 * with `app.bypass_rls = 'true'` scoped strictly to the current transaction.
 */
export async function withSuperAdminBypassTx<T>(
  fn: (tx: TxClient) => Promise<T>,
): Promise<T> {
  const prisma = getPrisma();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    return fn(tx);
  });
}

export async function closePrisma(): Promise<void> {
  if (prismaClient) {
    await prismaClient.$disconnect();
    prismaClient = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}
