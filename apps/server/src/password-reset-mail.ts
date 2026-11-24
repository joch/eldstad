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

export function createPasswordResetMailer(
  store: ChatStore,
  config: NonNullable<ReturnType<typeof readPasswordResetMailConfig>>,
  warn: () => void,
) {
  const transporter = nodemailer.createTransport(config.transport);
  const pending = new Set<string>();
  let running: Promise<void> | undefined;
  let closed = false;

  async function drain(): Promise<void> {
    for (const email of pending) {
      let token: string | undefined;
      try {
        token = await store.issuePasswordReset(email, "email");
        if (!token) continue;
        await transporter.sendMail({
          from: { name: "Eldstad", address: config.from },
          to: { name: "", address: email },
          subject: "Reset your Eldstad password",
          text: `Use this link to reset your Eldstad password. It expires in 30 minutes.\n\n${config.origin}/reset-password#${token}\n\nIf you didn’t request a password reset, you can ignore this email.`,
        });
      } catch {
        warn();
        if (token) await store.cancelPasswordResetEmail(token).catch(warn);
      } finally {
        pending.delete(email);
      }
    }
  }

  return {
    enqueue(email: string) {
      if (closed || pending.size >= maxPendingEmails) return;
      pending.add(email);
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
