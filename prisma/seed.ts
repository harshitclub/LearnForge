import "dotenv/config";
import { randomBytes } from "node:crypto";
import { hashPassword } from "../src/infra/crypto.js";
import { withSuperAdminBypassTx, closePrisma } from "../src/infra/prisma.js";
import { getEnv } from "../src/infra/env.js";
const env = getEnv();
const db = new URL(env.DATABASE_URL);
if (
  env.NODE_ENV !== "development" ||
  !["localhost", "127.0.0.1"].includes(db.hostname) ||
  db.pathname !== "/lms_dev"
)
  throw Error("Only local lms_dev can be seeded");
const email = "harshit@test.com";
const password = "Harshit@7505";
try {
  const passwordHash = await hashPassword(password);
  const existing = await withSuperAdminBypassTx(async (tx) => {
    const admin = await tx.user.findFirst({
      where: { role: "SUPER_ADMIN" },
      select: { email: true },
    });
    if (admin) return admin;
    await tx.organization.create({
      data: {
        name: "LearnForge Platform",
        slug: "learnforge-platform",
        maxEmployees: 10,
        users: {
          create: {
            email,
            fullName: "Platform Admin",
            passwordHash,
            role: "SUPER_ADMIN",
            status: "ACTIVE",
          },
        },
      },
    });
  });
  if (existing) console.log("Existing super admin", existing.email);
  else
    console.log("Local admin", email, "One-time display of password", password);
} finally {
  await closePrisma();
}
