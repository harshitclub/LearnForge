import type { Prisma } from "../../generated/prisma/client.js";
import type { TxClient } from "../../infra/prisma.js";

export async function writeOutboxEvent(
  tx: TxClient,
  params: {
    organizationId: string | null;
    eventType: string;
    payload: Prisma.InputJsonValue;
  },
) {
  return tx.outboxEvent.create({
    data: {
      organizationId: params.organizationId,
      eventType: params.eventType,
      payload: params.payload,
      status: "PENDING",
    },
  });
}
