import type { FastifyInstance } from "fastify";
import { closePrisma } from "../src/infra/prisma.js";
import { closeRedisCache } from "../src/infra/redisCache.js";
import { closeRedisQueue } from "../src/infra/redisQueue.js";
export async function shutdown(app: FastifyInstance) {
  try {
    await app.close();
  } finally {
    await Promise.all([closePrisma(), closeRedisCache(), closeRedisQueue()]);
  }
}
