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

## Project Status

Currently under active development.

## Author

Harshit Kumar