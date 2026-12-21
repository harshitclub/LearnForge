import type { TxClient } from "../../infra/prisma.js";
import { UnauthorizedError } from "../../shared/errors/AppError.js";

// Serialize session creation, rotation and revocation before locking individual tokens.
export async function lockAccount(tx: TxClient, userId: string) {
  const [user] = await tx.$queryRaw<
    Array<{ token_version: number }>
  >`SELECT token_version FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
  if (!user)
    throw new UnauthorizedError("TOKEN_REVOKED", "Session has been revoked");
  return user.token_version;
}

// Store only a coarse label. Browser strings are untrusted and never used for authorization.
export function deviceLabel(agent = "") {
  const browser = /Edg(A|iOS)?\//.test(agent)
    ? "Edge"
    : /Firefox|FxiOS/.test(agent)
      ? "Firefox"
      : /Chrome|CriOS/.test(agent)
        ? "Chrome"
        : /Safari/.test(agent)
          ? "Safari"
          : "Unknown browser";
  const os = /Android/.test(agent)
    ? "Android"
    : /iPhone|iPad/.test(agent)
      ? "iOS"
      : /Windows/.test(agent)
        ? "Windows"
        : /Macintosh/.test(agent)
          ? "macOS"
          : /Linux/.test(agent)
            ? "Linux"
            : "";
  return os ? browser + " on " + os : browser;
}
