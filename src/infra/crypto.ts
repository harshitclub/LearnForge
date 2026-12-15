import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import { AppError } from "../shared/errors/AppError.js";
import { getEnv } from "./env.js";
import type { ActorRole } from "../shared/plugins/tenant.js";

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
  raw: false,
} as const;

// Bound concurrent Argon2id operations and waiting queue to prevent OOM under bursts
const MAX_CONCURRENT_ARGON2 = 4;
const MAX_ARGON2_QUEUE = 50;
let activeArgon2 = 0;
const argon2WaitQueue: Array<() => void> = [];

async function withArgon2Limit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeArgon2 >= MAX_CONCURRENT_ARGON2) {
    if (argon2WaitQueue.length >= MAX_ARGON2_QUEUE) {
      throw new AppError(
        503,
        "AUTH_OVERLOADED",
        "Authentication service is busy; please retry shortly",
      );
    }
    await new Promise<void>((resolve) => {
      argon2WaitQueue.push(resolve);
    });
  }
  activeArgon2++;
  try {
    return await fn();
  } finally {
    activeArgon2--;
    const next = argon2WaitQueue.shift();
    if (next) next();
  }
}

export async function hashPassword(password: string): Promise<string> {
  return withArgon2Limit(() => argon2.hash(password, ARGON2_OPTIONS));
}

export async function verifyPassword(
  hash: string,
  password: string,
): Promise<boolean> {
  try {
    return await withArgon2Limit(() => argon2.verify(hash, password));
  } catch {
    return false;
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function generateRandomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function encryptSensitiveText(plaintext: string): string {
  const key = Buffer.from(getEnv().OUTBOX_ENCRYPTION_KEY, "hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSensitiveText(ciphertext: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted payload format");
  }
  const [ivHex, tagHex, dataHex] = parts as [string, string, string];
  const key = Buffer.from(getEnv().OUTBOX_ENCRYPTION_KEY, "hex");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export interface AccessJwtPayload {
  typ: "access";
  sub: string;
  orgId: string;
  role: ActorRole;
  tv: number;
  mfaPending?: boolean;
}

export function signAccessJwt(
  payload: Omit<AccessJwtPayload, "typ">,
): string {
  return jwt.sign({ ...payload, typ: "access" }, getEnv().JWT_ACCESS_SECRET, {
    algorithm: "HS256",
    expiresIn: "10m",
  });
}

export function verifyAccessJwt(token: string): AccessJwtPayload {
  const decoded = jwt.verify(token, getEnv().JWT_ACCESS_SECRET, {
    algorithms: ["HS256"],
  }) as Partial<AccessJwtPayload>;
  if (decoded.typ !== "access" || !decoded.sub || !decoded.orgId) {
    throw new Error("Invalid access token type");
  }
  return decoded as AccessJwtPayload;
}

export interface MfaChallengePayload {
  typ: "mfa_challenge";
  sub: string;
  jti: string;
}

export function signMfaChallengeJwt(userId: string): {
  token: string;
  jti: string;
} {
  const jti = randomUUID();
  const token = jwt.sign(
    { typ: "mfa_challenge", sub: userId, jti },
    getEnv().JWT_ACCESS_SECRET,
    { algorithm: "HS256", expiresIn: "5m" },
  );
  return { token, jti };
}

export function verifyMfaChallengeJwt(token: string): MfaChallengePayload {
  const decoded = jwt.verify(token, getEnv().JWT_ACCESS_SECRET, {
    algorithms: ["HS256"],
  }) as Partial<MfaChallengePayload>;
  if (decoded.typ !== "mfa_challenge" || !decoded.sub || !decoded.jti) {
    throw new Error("Invalid MFA challenge token");
  }
  return decoded as MfaChallengePayload;
}
