import nodemailer, { type Transporter } from "nodemailer";
import { getEnv } from "./env.js";

let transporter: Transporter | null = null;

export function getMailer(): Transporter {
  if (transporter) return transporter;
  const env = getEnv();
  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    pool: true,
    maxConnections: 3,
    maxMessages: 100,
    auth:
      env.SMTP_USER && env.SMTP_PASS
        ? { user: env.SMTP_USER, pass: env.SMTP_PASS }
        : undefined,
  });
  return transporter;
}

export function classifySmtpError(err: unknown): {
  retryable: boolean;
  message: string;
} {
  const e = err as { responseCode?: number; code?: string; message?: string };
  const message = e?.message ?? "Unknown SMTP error";
  const code = e?.responseCode;
  // Permanent 5xx SMTP rejections (invalid mailbox, policy reject) should not retry
  if (typeof code === "number" && code >= 500 && code < 600) {
    return { retryable: false, message };
  }
  return { retryable: true, message };
}

export async function closeMailer(): Promise<void> {
  if (transporter) {
    transporter.close();
    transporter = null;
  }
}
