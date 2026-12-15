import { buildApp } from "./app.js";
import { getEnv } from "./infra/env.js";
import { closePrisma } from "./infra/prisma.js";
import { closeRedisCache } from "./infra/redisCache.js";
import { closeRedisQueue } from "./infra/redisQueue.js";

const env = getEnv();
const app = buildApp();

async function shutdown(signal: string) {
  app.log.info({ signal }, "Shutting down API server...");
  try {
    await app.close();
    await Promise.allSettled([
      closePrisma(),
      closeRedisCache(),
      closeRedisQueue(),
    ]);
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, "Error during shutdown");
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

try {
  await app.listen({ port: env.PORT, host: env.HOST });
} catch (err) {
  app.log.error({ err }, "Failed to start server");
  process.exit(1);
}
