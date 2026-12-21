import type { FastifyInstance } from "fastify";
import { calendarRoutes } from "./calendar.js";
import { pathRoutes } from "./paths.js";
import { catalogRoutes } from "./catalog.js";
import { studyRoutes } from "./study.js";
export async function experienceRoutes(app: FastifyInstance) {
  catalogRoutes(app);
  pathRoutes(app);
  studyRoutes(app);
  calendarRoutes(app);
}
