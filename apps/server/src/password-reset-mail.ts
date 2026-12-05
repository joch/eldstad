import { setImmediate } from "node:timers/promises";
import nodemailer from "nodemailer";
import { z } from "zod";
import { isLoopback } from "./public-origin.js";
import type { ChatStore } from "./store.js";

const maxPendingEmails = 32;

export function readPasswordResetMailConfig(env: NodeJS.ProcessEnv, origin: URL) {
  const { ELDSTAD_SMTP_URL, ELDSTAD_EMAIL_FROM } = env;
  if (!ELDSTAD_SMTP_URL && !ELDSTAD_EMAIL_FROM) return;
  if (!ELDSTAD_EMAIL_FROM || !z.email().max(254).safeParse(ELDSTAD_EMAIL_FROM).success) {
    throw new Error("ELDSTAD_EMAIL_FROM must contain a sender email address.");
  }
  const invalidSmtpUrl = () => new Error("ELDSTAD_SMTP_URL must contain an smtp:// or smtps:// URL with a host and optional port and credentials.");
  const smtp = URL.parse(ELDSTAD_SMTP_URL ?? "");
  if (!smtp || !["smtp:", "smtps:"].includes(smtp.protocol) || !smtp.hostname
      || (smtp.pathname && smtp.pathname !== "/") || smtp.search || smtp.hash || smtp.port === "0") {
    throw invalidSmtpUrl();
  }

  let user: string;
  let pass: string;
  try {
    user = decodeURIComponent(smtp.username);
    pass = decodeURIComponent(smtp.password);
  } catch {
    throw invalidSmtpUrl();
  }
  if (Boolean(user) !== Boolean(pass)) throw invalidSmtpUrl();

  const hostname = smtp.hostname.toLowerCase();
  const secure = smtp.protocol === "smtps:";
  return {
    from: ELDSTAD_EMAIL_FROM,
    origin: origin.origin,
    transport: {
      host: hostname.replace(/^\[(.*)\]$/, "$1"),
      port: Number(smtp.port || (secure ? 465 : 587)),
      secure,
      requireTLS: !secure && !(isLoopback(hostname) && isLoopback(origin.hostname)),
      ...(user && { auth: { user, pass } }),
      tls: { rejectUnauthorized: true },
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 10_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    },
  };
}

type MailConfig = NonNullable<ReturnType<typeof readPasswordResetMailConfig>>;

function createAccountMailer<Request>(
  config: MailConfig,
  warn: () => void,
  prepare: (email: string, request: Request) => Promise<{
    subject: string;
    text: string;
    cancel: () => Promise<unknown>;
  } | undefined>,
) {
  const transporter = nodemailer.createTransport(config.transport);
  const pending = new Map<string, Request>();
  let running: Promise<void> | undefined;
  let closed = false;

  async function drain(): Promise<void> {
    for (const [email, request] of pending) {
      let message: Awaited<ReturnType<typeof prepare>>;
      try {
        message = await prepare(email, request);
        if (!message) continue;
        await transporter.sendMail({
          from: { name: "Eldstad", address: config.from },
          to: { name: "", address: email },
          subject: message.subject,
          text: message.text,
        });
      } catch {
        warn();
        if (message) await message.cancel().catch(warn);
      } finally {
        pending.delete(email);
      }
    }
  }

  return {
    enqueue(email: string, request: Request) {
      if (closed || pending.has(email) || pending.size >= maxPendingEmails) return;
      pending.set(email, request);
      running ??= setImmediate().then(drain).finally(() => { running = undefined; });
    },
    async close() {
      closed = true;
      pending.clear();
      await running;
      transporter.close();
    },
  };
}

export function createWorkspaceInvitationMailer(config: MailConfig, warn: () => void) {
  const transporter = nodemailer.createTransport(config.transport);
  return async (email: string, url: string) => {
    try {
      await transporter.sendMail({
        from: { name: "Eldstad", address: config.from },
        to: { name: "", address: email },
        subject: "You’re invited to join an Eldstad workspace",
        text: `Open this one-time link to join the Eldstad workspace. It expires in 48 hours.\n\n${url}\n\nIf you weren’t expecting this invitation, you can ignore this email.`,
      });
      return "sent" as const;
    } catch {
      warn();
      return "failed" as const;
    }
  };
}

export function createPasswordResetMailer(store: ChatStore, config: MailConfig, warn: () => void) {
  const queue = createAccountMailer<void>(config, warn, async (email) => {
    const token = await store.issuePasswordReset(email, "email");
    if (!token) return;
    return {
      subject: "Reset your Eldstad password",
      text: `Use this link to reset your Eldstad password. It expires in 30 minutes.\n\n${config.origin}/reset-password#${token}\n\nIf you didn’t request a password reset, you can ignore this email.`,
      cancel: () => store.cancelPasswordResetEmail(token),
    };
  });
  return { enqueue: (email: string) => queue.enqueue(email, undefined), close: queue.close };
}

export function createWorkspaceSignupMailer(store: ChatStore, config: MailConfig, warn: () => void) {
  return createAccountMailer<string | undefined>(config, warn, async (email, inviteToken) => {
    const token = await store.issueWorkspaceSignupVerification(email, inviteToken);
    if (!token) return;
    return {
      subject: "Verify your email to join Eldstad",
      text: `Open this link to verify your email and finish creating your Eldstad account. It expires in 30 minutes.\n\n${config.origin}/join#${token}\n\nIf you didn’t request an account, you can ignore this email.`,
      cancel: () => store.cancelWorkspaceSignupVerification(token),
    };
  });
}

export function createGuestSignupMailer(store: ChatStore, config: MailConfig, warn: () => void) {
  return createAccountMailer<string>(config, warn, async (email, inviteToken) => {
    const token = await store.issueGuestSignupVerification(email, inviteToken);
    if (!token) return;
    return {
      subject: "Verify your email to join Eldstad as a guest",
      text: `Use this link to verify your email and accept the guest invitation. It expires in 30 minutes.\n\n${config.origin}/guest-join#${token}\n\nIf you didn’t request this, you can ignore this email.`,
      cancel: () => store.cancelGuestSignupVerification(token),
    };
  });
}
