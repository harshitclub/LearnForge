import { describe, expect, it, beforeAll } from "vitest";
import { buildApp } from "../src/app.js";
import { resolveTenantContext } from "../src/shared/plugins/tenant.js";

beforeAll(() => {
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = "postgresql://app_runtime:app_runtime_dev_pw@localhost:5432/lms_dev";
  process.env.DIRECT_URL = "postgresql://postgres:postgres@localhost:5432/lms_dev";
  process.env.REDIS_CACHE_URL = "redis://localhost:6379";
  process.env.REDIS_QUEUE_URL = "redis://localhost:6380";
  process.env.S3_ENDPOINT = "http://localhost:9000";
  process.env.S3_PUBLIC_ENDPOINT = "http://localhost:9000";
  process.env.S3_REGION = "us-east-1";
  process.env.S3_ACCESS_KEY = "minioadmin";
  process.env.S3_SECRET_KEY = "minioadmin";
  process.env.S3_BUCKET = "lms-private-dev";
  process.env.S3_FORCE_PATH_STYLE = "true";
  process.env.JWT_ACCESS_SECRET = "test_access_secret_at_least_32_characters_long";
  process.env.JWT_REFRESH_SECRET = "test_refresh_secret_at_least_32_characters_long";
  process.env.OUTBOX_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
});

describe("Day 1 Foundation", () => {
  it("GET /health returns 200 ok", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
  });

  it("GET /metrics returns Prometheus metrics", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("http_requests_total");
    await app.close();
  });

  it("resolveTenantContext enforces org lock for CLIENT_ADMIN and allows SUPER_ADMIN override", () => {
    expect(
      resolveTenantContext(
        { userId: "u1", organizationId: "org-a", role: "CLIENT_ADMIN" },
        "org-a",
      ),
    ).toBe("org-a");

    expect(() =>
      resolveTenantContext(
        { userId: "u1", organizationId: "org-a", role: "CLIENT_ADMIN" },
        "org-b",
      ),
    ).toThrow(/Cross-organization access/);

    expect(
      resolveTenantContext(
        { userId: "sa1", organizationId: "org-platform", role: "SUPER_ADMIN" },
        "org-b",
      ),
    ).toBe("org-b");
  });
});
