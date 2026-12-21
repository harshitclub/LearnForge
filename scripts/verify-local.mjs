import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";

const project = "lfverify" + randomBytes(5).toString("hex");
const args = [
  "compose",
  "-p",
  project,
  "-f",
  "docker/docker-compose.dev.yml",
  "-f",
  "docker/docker-compose.verify.yml",
];
const docker = (...cmd) =>
  execFileSync("docker", [...args, ...cmd], {
    encoding: "utf8",
    timeout: 180000,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const run = (...cmd) =>
  execFileSync(process.execPath, cmd, { stdio: "inherit" });
const npm = (script) => run(process.env.npm_execpath, "run", script);
const address = (name, port) => docker("port", name, String(port));
const pg = (...cmd) => docker("exec", "-T", "postgres", ...cmd);
function snapshot(db) {
  // Compare every public table including migration records, plus forced RLS flags.
  const sql = `SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(md5(row_to_json(t)::text), '''' ORDER BY md5(row_to_json(t)::text)), '''')) FROM public.%I t', tablename,tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename`;
  const queries = pg("psql", "-U", "postgres", "-d", db, "-Atc", sql).split(
    /\r?\n/,
  );
  queries.push(
    "SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname",
  );
  return pg(
    "psql",
    "-U",
    "postgres",
    "-d",
    db,
    "-v",
    "ON_ERROR_STOP=1",
    "-Atc",
    queries.join(";"),
  );
}
// Docker can assign a different ephemeral host port after a container restart.
const ports = [createServer(), createServer()];
for (const server of ports) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}
process.env.LF_CACHE_PORT = String(ports[0].address().port);
process.env.LF_QUEUE_PORT = String(ports[1].address().port);
await Promise.all(ports.map((s) => new Promise((resolve) => s.close(resolve))));
try {
  docker(
    "up",
    "-d",
    "--wait",
    "postgres",
    "redis-cache",
    "redis-queue",
    "minio",
  );
  docker("run", "--rm", "--no-deps", "minio-init");
  const host = address("postgres", 5432),
    s3 = "http://" + address("minio", 9000);
  Object.assign(process.env, {
    NODE_ENV: "test",
    RUN_INTEGRATION_TESTS: "true",
    LOG_LEVEL: "error",
    FRONTEND_ORIGIN: "http://localhost:3000",
    DATABASE_URL:
      "postgresql://app_runtime:app_runtime_dev_pw@" + host + "/lms_dev",
    WORKER_DATABASE_URL:
      "postgresql://app_worker:app_worker_dev_pw@" + host + "/lms_dev",
    DIRECT_URL: "postgresql://postgres:postgres@" + host + "/lms_dev",
    REDIS_CACHE_URL: "redis://" + address("redis-cache", 6379),
    REDIS_QUEUE_URL: "redis://" + address("redis-queue", 6379),
    S3_ENDPOINT: s3,
    S3_PUBLIC_ENDPOINT: s3,
    S3_REGION: "us-east-1",
    S3_ACCESS_KEY: "minioadmin",
    S3_SECRET_KEY: "minioadmin",
    S3_BUCKET: "lms-private-dev",
    S3_FORCE_PATH_STYLE: "true",
    JWT_ACCESS_SECRET: randomBytes(32).toString("hex"),
    JWT_REFRESH_SECRET: randomBytes(32).toString("hex"),
    OUTBOX_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  });
  npm("prisma:generate");
  npm("prisma:migrate");
  npm("typecheck");
  npm("build");
  run(
    "node_modules/vitest/vitest.mjs",
    "run",
    "--silent",
    ...(process.argv.includes("--integration-only")
      ? ["--exclude", "**/*.unit.test.ts"]
      : []),
    process.platform === "win32" ? "--pool=forks" : "--pool=threads",
    "--no-file-parallelism",
    "--testTimeout=15000",
    "--hookTimeout=20000",
  );
  run("scripts/check-traffic.mjs", project);
  pg(
    "pg_dump",
    "-U",
    "postgres",
    "-Fc",
    "-f",
    "/tmp/verification.dump",
    "lms_dev",
  );
  pg("createdb", "-U", "postgres", "lms_restore");
  pg(
    "pg_restore",
    "-U",
    "postgres",
    "--exit-on-error",
    "-d",
    "lms_restore",
    "/tmp/verification.dump",
  );
  const original = snapshot("lms_dev");
  assert.match(original, /User\|[1-9]/);
  assert.equal(snapshot("lms_restore"), original);
  console.log("Restore verified across all public tables and RLS flags.");
} finally {
  docker("down", "--volumes", "--timeout", "2");
}
