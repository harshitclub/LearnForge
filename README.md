# LearnForge Backend

Multi-tenant B2B Learning Management System (LMS) backend service built as a modular monolith.

## Tech Stack

- Node.js, TypeScript, Fastify, Zod
- PostgreSQL (Prisma ORM v7)
- Redis (caching, rate limiting, progress buffering, BullMQ)
- S3-compatible storage (MinIO locally, Cloudflare R2 in production)
- Docker, Prometheus, Grafana, Vitest

## Local Setup

1. Copy environment variables:
   ```powershell
   Copy-Item .env.example .env
   ```

2. Start local infrastructure:
   ```powershell
   docker compose -f docker/docker-compose.dev.yml up -d
   ```

3. Install dependencies, generate Prisma client, and apply migrations:
   ```powershell
   npm install
   npx prisma generate
   npx prisma migrate deploy
   ```

4. Run the API, worker, and tests:
   ```powershell
   npm run dev
   npm run worker:dev
   npm test
   ```
