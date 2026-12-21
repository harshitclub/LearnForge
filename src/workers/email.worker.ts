import { reminderRecipient } from "../modules/notifications/reminders.js";
import { UnrecoverableError, Worker, type Job } from "bullmq";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  renderCertificateEmail,
  renderInvitationEmail,
  renderPasswordResetEmail,
  renderVerificationEmail,
} from "../emails/templates.js";
import { decryptSensitiveText } from "../infra/crypto.js";
import { getEnv } from "../infra/env.js";
import { classifySmtpError, getMailer } from "../infra/mailer.js";
import { getRedisQueue } from "../infra/redisQueue.js";
import { EMAIL_QUEUE_NAME } from "../shared/outbox/dispatcher.js";

export interface EmailJobData {
  outboxEventId: string;
  organizationId: string | null;
  eventType:
    | "SEND_REMINDER_EMAIL"
    | "SEND_CERTIFICATE_EMAIL"
    | "SEND_INVITE_EMAIL"
    | "SEND_VERIFICATION_EMAIL"
    | "SEND_PASSWORD_RESET_EMAIL";
  payload: Record<string, unknown>;
}

export async function processEmailJob(
  prisma: PrismaClient,
  job: Pick<Job<EmailJobData>, "data">,
  sendOverride?: (msg: {
    to: string;
    subject: string;
    html: string;
    text: string;
  }) => Promise<{ messageId?: string }>,
): Promise<void> {
  const { outboxEventId, organizationId, eventType, payload } = job.data;
  const reminder =
    eventType === "SEND_REMINDER_EMAIL" && organizationId
      ? await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_org_id',${organizationId},true)`;
          return reminderRecipient(
            tx,
            organizationId,
            String(payload.notificationId),
          );
        })
      : undefined;
  if (eventType === "SEND_REMINDER_EMAIL" && !reminder) return;
  const recipientEmail =
    reminder?.email ?? String(payload.recipientEmail ?? payload.email ?? "");
  if (!recipientEmail) {
    throw new UnrecoverableError("Missing recipient email in outbox payload");
  }

  // Idempotency guard: if already SENT for this outboxEventId, do not resend SMTP
  const existingSent = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    return tx.emailDelivery.findFirst({
      where: { outboxEventId, status: "SENT" },
    });
  });
  if (existingSent) return;

  const env = getEnv();
  let rendered: { subject: string; html: string; text: string };
  let templateName = "unknown";

  if (reminder) {
    templateName = "training-reminder";
    const url = env.FRONTEND_ORIGIN + "/learn/courses/" + reminder.courseId;
    const safe = reminder.message
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    rendered = {
      subject: "3aLearn training reminder",
      text: reminder.message + "\n" + url,
      html: "<p>" + safe + '</p><a href="' + url + '">View course</a>',
    };
  } else if (eventType === "SEND_CERTIFICATE_EMAIL") {
    templateName = "certificate-issued";
    rendered = await renderCertificateEmail(
      env.FRONTEND_ORIGIN +
        "/verify/" +
        encodeURIComponent(String(payload.verificationCode)),
    );
  } else if (eventType === "SEND_INVITE_EMAIL") {
    templateName = "user-invitation";
    const token = decryptSensitiveText(String(payload.encryptedToken));
    const acceptUrl = `${env.FRONTEND_ORIGIN}/accept-invite?token=${encodeURIComponent(token)}`;
    rendered = await renderInvitationEmail({
      organizationName: String(payload.organizationName ?? "LearnForge"),
      role: String(payload.role ?? "EMPLOYEE"),
      acceptUrl,
    });
  } else if (eventType === "SEND_VERIFICATION_EMAIL") {
    templateName = "email-verification";
    const token = decryptSensitiveText(String(payload.encryptedToken));
    const verifyUrl = `${env.FRONTEND_ORIGIN}/verify-email?token=${encodeURIComponent(token)}`;
    rendered = await renderVerificationEmail({
      fullName: String(payload.fullName ?? "Learner"),
      verifyUrl,
    });
  } else if (eventType === "SEND_PASSWORD_RESET_EMAIL") {
    templateName = "password-reset";
    const token = decryptSensitiveText(String(payload.encryptedToken));
    const resetUrl = `${env.FRONTEND_ORIGIN}/reset-password?token=${encodeURIComponent(token)}`;
    rendered = await renderPasswordResetEmail({ resetUrl });
  } else {
    throw new UnrecoverableError(
      `Unsupported email eventType: ${String(eventType)}`,
    );
  }

  const delivery = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
    const existing = await tx.emailDelivery.findFirst({
      where: { outboxEventId },
    });
    if (existing) {
      return tx.emailDelivery.update({
        where: { id: existing.id },
        data: { attempts: { increment: 1 } },
      });
    }
    return tx.emailDelivery.create({
      data: {
        organizationId,
        outboxEventId,
        recipientEmail,
        templateName,
        status: "PENDING",
        attempts: 1,
      },
    });
  });

  try {
    const info = sendOverride
      ? await sendOverride({
          to: recipientEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        })
      : await getMailer().sendMail({
          from: env.SMTP_FROM,
          to: recipientEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        });

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      await tx.emailDelivery.update({
        where: { id: delivery.id },
        data: {
          status: "SENT",
          providerMessageId: info.messageId ?? null,
          sentAt: new Date(),
          lastError: null,
        },
      });
    });
  } catch (err) {
    const classified = classifySmtpError(err);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'true', true)`;
      await tx.emailDelivery.update({
        where: { id: delivery.id },
        data: {
          status: "FAILED",
          lastError: classified.message.slice(0, 500),
        },
      });
    });
    if (!classified.retryable) {
      throw new UnrecoverableError(classified.message);
    }
    throw err;
  }
}

export function createEmailWorker(prisma: PrismaClient): Worker<EmailJobData> {
  return new Worker<EmailJobData>(
    EMAIL_QUEUE_NAME,
    async (job) => processEmailJob(prisma, job),
    {
      connection: getRedisQueue() as never,
      concurrency: 2,
      limiter: { max: 20, duration: 60_000 },
    },
  );
}
