import type { FastifyInstance } from "fastify";
import { planRoutes } from "./plans.js";
import { analyticsRoutes } from "./analytics.js";
import { operationsRoutes } from "./operations.js";
import { governanceRoutes } from "./governance.js";
export async function platformRoutes(app: FastifyInstance) {
  governanceRoutes(app);
  analyticsRoutes(app);
  planRoutes(app);
  operationsRoutes(app);
}
