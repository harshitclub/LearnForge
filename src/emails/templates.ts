import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import { render } from "@react-email/render";
import React from "react";

interface BaseEmailProps {
  preview: string;
  heading: string;
  bodyText: string;
  ctaLabel: string;
  ctaUrl: string;
  footerNote: string;
}

function LearnForgeEmail({
  preview,
  heading,
  bodyText,
  ctaLabel,
  ctaUrl,
  footerNote,
}: BaseEmailProps) {
  return React.createElement(
    Html,
    null,
    React.createElement(Head, null),
    React.createElement(Preview, null, preview),
    React.createElement(
      Body,
      {
        style: {
          backgroundColor: "#F6F8FC",
          fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          padding: "24px 12px",
        },
      },
      React.createElement(
        Container,
        {
          style: {
            backgroundColor: "#FFFFFF",
            border: "1px solid #E2E8F0",
            borderRadius: "6px",
            padding: "28px",
            maxWidth: "520px",
          },
        },
        React.createElement(
          Heading,
          { style: { fontSize: "20px", color: "#111827", margin: "0 0 12px" } },
          heading,
        ),
        React.createElement(
          Text,
          { style: { fontSize: "14px", lineHeight: "1.6", color: "#334155" } },
          bodyText,
        ),
        React.createElement(
          Section,
          { style: { margin: "20px 0" } },
          React.createElement(
            Button,
            {
              href: ctaUrl,
              style: {
                backgroundColor: "#4F46E5",
                color: "#FFFFFF",
                padding: "10px 18px",
                borderRadius: "4px",
                fontSize: "14px",
                fontWeight: "600",
                textDecoration: "none",
              },
            },
            ctaLabel,
          ),
        ),
        React.createElement(Hr, { style: { borderColor: "#E2E8F0", margin: "20px 0" } }),
        React.createElement(
          Text,
          { style: { fontSize: "12px", color: "#64748B", margin: 0 } },
          footerNote,
        ),
      ),
    ),
  );
}

export async function renderInvitationEmail(params: {
  organizationName: string;
  role: string;
  acceptUrl: string;
}): Promise<{ subject: string; html: string; text: string }> {
  const subject = `You're invited to ${params.organizationName} on LearnForge`;
  const el = React.createElement(LearnForgeEmail, {
    preview: subject,
    heading: `Join ${params.organizationName} on LearnForge`,
    bodyText: `You have been invited as ${params.role}. Click below to set your password and activate your workspace account.`,
    ctaLabel: "Accept Invitation",
    ctaUrl: params.acceptUrl,
    footerNote:
      "This invitation expires in 72 hours. If you did not expect this email, you can ignore it.",
  });
  const html = await render(el);
  const text = `Join ${params.organizationName} on LearnForge (${params.role}): ${params.acceptUrl}`;
  return { subject, html, text };
}

export async function renderVerificationEmail(params: {
  fullName: string;
  verifyUrl: string;
}): Promise<{ subject: string; html: string; text: string }> {
  const subject = "Verify your LearnForge email address";
  const el = React.createElement(LearnForgeEmail, {
    preview: subject,
    heading: "Verify your email address",
    bodyText: `Hi ${params.fullName}, please confirm your email address to activate your LearnForge account.`,
    ctaLabel: "Verify Email",
    ctaUrl: params.verifyUrl,
    footerNote: "This verification link expires in 24 hours.",
  });
  const html = await render(el);
  const text = `Verify your LearnForge email: ${params.verifyUrl}`;
  return { subject, html, text };
}

export async function renderPasswordResetEmail(params: {
  resetUrl: string;
}): Promise<{ subject: string; html: string; text: string }> {
  const subject = "Reset your LearnForge password";
  const el = React.createElement(LearnForgeEmail, {
    preview: subject,
    heading: "Reset your password",
    bodyText:
      "We received a request to reset your LearnForge password. Use the button below to choose a new password.",
    ctaLabel: "Reset Password",
    ctaUrl: params.resetUrl,
    footerNote:
      "This link expires in 30 minutes. If you did not request a reset, ignore this email.",
  });
  const html = await render(el);
  const text = `Reset your LearnForge password: ${params.resetUrl}`;
  return { subject, html, text };
}

export async function renderCertificateEmail(verifyUrl: string) {
  const subject = "Your LearnForge certificate is ready";
  const el = React.createElement(LearnForgeEmail, {
    preview: subject,
    heading: subject,
    bodyText: "Sign in to download your certificate.",
    ctaLabel: "Verify certificate",
    ctaUrl: verifyUrl,
    footerNote: "LearnForge",
  });
  return { subject, html: await render(el), text: subject + " " + verifyUrl };
}
