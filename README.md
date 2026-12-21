# LearnForge

LearnForge is a multi-tenant B2B Learning Management System (LMS) designed for corporate learning, employee training, assessments, and certification.

The backend follows a modular monolith architecture with a focus on scalability, security, reliability, data integrity, and maintainability.

## Tech Stack

- **Runtime:** Node.js
- **Language:** TypeScript
- **Framework:** Fastify
- **Database:** PostgreSQL (Neon)
- **ORM:** Prisma ORM 7
- **Caching:** Redis (Upstash)
- **Background Jobs:** BullMQ
- **Object Storage:** Cloudflare R2 / MinIO
- **Email:** Nodemailer
- **Logging:** Pino
- **Monitoring:** Prometheus and Grafana
- **Testing:** Vitest
- **Infrastructure:** Docker, Nginx, AWS EC2

## Key Features

- Multi-tenant architecture with tenant isolation
- Authentication and role-based access control
- Organization and employee management
- Employee seat allocation
- Course management and versioning
- Secure video delivery and progress tracking
- Online assessments and automated grading
- Certificate generation and verification
- Background job processing
- Administrative audit logs

## Engineering Highlights

- Modular monolith architecture
- Framework-independent business logic
- PostgreSQL Row-Level Security
- Transactional Outbox Pattern
- Redis write-behind caching
- Database transactions and concurrency control
- Idempotent API operations
- Provider-independent infrastructure adapters
- Graceful shutdown and structured logging

## Development Environment

The backend uses Docker-based local infrastructure, enabling development without external cloud service accounts.

### Run locally on Windows

Run these commands from the backend folder with Docker Desktop running. On a new checkout install dependencies with `npm.cmd ci` and prepare a private `.env` from `.env.example`. Keep the local PostgreSQL, Redis and MinIO URLs for this workflow. Use your own JWT secrets and encryption key.

```powershell
npm.cmd run docker:up
npm.cmd run prisma:generate
npm.cmd run prisma:migrate
npm.cmd run db:seed
npm.cmd run dev
```

The seed targets local development database `lms_dev`. It prints a randomly generated password once for a new super admin. Save it privately. If an admin exists, the seed prints the existing email and leaves credentials unchanged. Run the seed before inserting test fixtures.

Start `npm.cmd run worker:dev` in a second terminal from the same folder. Check [readiness](http://localhost:4000/ready), [Swagger](http://localhost:4000/docs), [Mailpit](http://localhost:8025) and [MinIO](http://localhost:9001). Mailpit uses port 1025 for SMTP. Leave SMTP credentials empty for local testing. Keep this environment on a trusted local network.

On later starts use `npm.cmd run docker:up` and start both Node processes again. Apply pending migrations after updating the code. To stop, press Ctrl+C in both terminals and run `npm.cmd run docker:down`. Named volumes persist. Optional monitoring starts with `docker compose -f docker/docker-compose.dev.yml up -d prometheus grafana`. The local scraper uses host.docker.internal on ports 4000 and 9100. For production keep metrics private and block /metrics at the public reverse proxy.

### Testing and API notes

Run the following commands from the indicated folder. The unit tests use no running services. The integration and browser suites each create an isolated Docker stack and delete only their own temporary volumes.

| Layer | Folder | Command | Checks |
| --- | --- | --- | --- |
| Unit | frontend | `npm.cmd run test:unit` | Node 24 runs the API client with simulated fetch responses, including aborted reads, transient failures, failed writes and refresh races. |
| Unit | backend | `npm.cmd run test:unit` | Video timing, watch intervals, heartbeat validation, calendar time zones, answer choices and organization boundaries. |
| Integration | backend | `npm.cmd run test:integration` | Real PostgreSQL, Redis and storage, HTTP handlers, jobs, recovery and restore. Requires Docker. |
| End to end | backend | `npm.cmd run test:e2e` | Chrome with three independent sessions, two required lessons, an intentional API exit during navigation, session restoration, grading and sidebar checks. Requires the running development frontend, Chrome and Docker. |

The development API launcher restarts a failed process up to three times in a minute. Read the API terminal for the exit code or signal and any preceding error. If the process keeps failing, fix the reported problem and restart `npm.cmd run dev`. The frontend retries interrupted reads for about ten seconds and cancels pending retries when navigating away. A failed write or refresh request may need manual confirmation.

- Run `npm.cmd run verify:local` from the backend folder with Docker running. It creates a temporary stack, checks application and test types, runs the integration suite, tests cache and queue recovery, and compares a restored database before removing the temporary volumes.
- For browser checks, start the frontend with `npm.cmd run dev` from the frontend folder on localhost port 3000 with the default development API address. From the backend run `npm.cmd run verify:browser` with Docker and Google Chrome available. The script uses its own database, storage, mail inbox, API and worker. It tests all three roles with the included sample lesson. To test your own clips, append `-- first.mp4 second.mp4 third.mp4` using three local paths. Choose a short second clip because the test plays it through to completion.


- Run `npm.cmd run typecheck` and `npm.cmd run build`. Use a disposable development stack for `npm.cmd test -- --no-file-parallelism`. The integration suite writes data, processes queue events and exercises cleanup. Stop workers first.
- Import LearnForge.postman_collection.json from the workspace root. Set adminPassword and demoPassword as private values. All roles sign in with email and password. Invitation, verification and reset links go to Mailpit.
- For array responses from courses and certificates, request the next page using the last item id as cursor and a limit of 1?100. For /learn/courses use the last enrollmentId. Admin users, pending invitations and enrollment lists return items and nextCursor. CSV result pages use afterRow and nextRow.
- Repeat enrollment preserves the assigned version. A revoked enrollment needs reactivate=true in the enrollment JSON. Removing a course license blocks new playback sessions, renewal, assessment access and progress. Restoring the license preserves history. Completed courses can be rewatched.
- Use a conventional MP4 with a finite movie duration. Confirmation reads the movie header from storage. The signed URL expires in 15 minutes or sooner for a renewal near session expiry. Renew with POST /api/v1/learn/playback-sessions/{id}/renew. The session itself lasts two hours.
- Send watched intervals no longer than 45 seconds with increasing seq. playbackRate defaults to 1 and accepts 0.25?2. Allow enough elapsed time before reporting an interval. The server requires 90% unique coverage.
- The worker removes abandoned pending signups after seven days on its daily sweep. Those users can sign up again. Disabled accounts remain disabled. Regenerating an issued or failed certificate keeps its verification code and produces a new PDF version.

### Day 7 Phase 1

With Node 24, Docker Desktop and Docker Compose 2.24.4 or later, run `npm ci` once after checkout, then `npm run verify:local`. The GitHub Actions verification job runs this command on pushes and pull requests. It has read-only repository permissions and no deployment step.

The command creates an isolated Compose project with random local ports, generates Prisma Client, migrates the test database, checks types, builds and runs Vitest. It runs Autocannon against an ephemeral local Fastify instance with six password logins and 100 learner heartbeats at a target of 25 per second. It checks durable progress, stops and restarts each test Redis service, and checks PostgreSQL fallback and outbox delivery to BullMQ. Finally it restores a custom-format dump into a separate database and compares row counts, row digests and row security flags before removing the temporary stack.

The console reports throughput and latency. This short local run checks correctness under traffic. It does not establish production capacity. No SMTP credentials, external storage or hosting provider are needed.

## Project Status

Currently under active development.

## Author

Harshit Kumar