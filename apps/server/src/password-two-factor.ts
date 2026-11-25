import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins/two-factor";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RequestError, type ChatStore } from "./store.js";

const path = "/api/auth/two-factor";
export const verifyTotpPath = `${path}/verify-totp`;
export const verifyRecoveryCodePath = `${path}/verify-backup-code`;
export const confirmTwoFactorSetupPath = `${path}/confirm-setup`;

export type PasswordAttempt = { kind: "password"; verifiedHash?: string }
  | { kind: "second-factor"; challenge?: { userId: string; passwordProof: string } };

export const passwordAttempt = new AsyncLocalStorage<PasswordAttempt>();
export const passwordProofField = { type: "string", required: false, input: false, returned: false } as const;

export async function bindPasswordProof(verification: { identifier: string }) {
  const attempt = passwordAttempt.getStore();
  // Better Auth also writes a separate attempt counter with a `2fa-attempts-` identifier.
  if (attempt?.kind === "password" && attempt.verifiedHash && /^2fa-[A-Za-z0-9_-]{20}$/.test(verification.identifier)) {
    return { data: { passwordProof: createHash("sha256").update(attempt.verifiedHash).digest("hex") } };
  }
}

export function passwordTwoFactor(store: ChatStore) {
  const plugin = twoFactor({ issuer: "Eldstad" });
  return {
    ...plugin,
    hooks: { ...plugin.hooks, before: [{
      matcher: (context: { path?: string }) => context.path === "/two-factor/verify-totp" || context.path === "/two-factor/verify-backup-code",
      handler: createAuthMiddleware(async (context) => {
        const attempt = passwordAttempt.getStore();
        if (attempt?.kind !== "second-factor") return;
        const cookie = context.context.createAuthCookie("two_factor");
        const identifier = await context.getSignedCookie(cookie.name, context.context.secret);
        const challenge = identifier && await store.readPasswordChallenge(identifier);
        if (!challenge || !await store.isBrowserSessionAllowed(challenge.userId, undefined, "password")) throw new APIError("UNAUTHORIZED", {
          code: "INVALID_TWO_FACTOR_COOKIE", message: "This sign-in attempt expired. Enter your password again.",
        });
        attempt.challenge = challenge;
      }),
    }] },
  };
}

type AuthHandler = (request: FastifyRequest, reply: FastifyReply, authPath?: string) => Promise<unknown>;

function schema(key: string, property: object) {
  return { body: { type: "object", properties: { [key]: property }, required: [key], additionalProperties: false } };
}

const passwordBody = schema("password", { type: "string", minLength: 1, maxLength: 128 });
const totpBody = schema("code", { type: "string", pattern: "^[0-9]{6}$" });
const recoveryCodeBody = schema("code", { type: "string", pattern: "^[0-9A-Za-z]{5}-[0-9A-Za-z]{5}$" });

export function registerPasswordTwoFactor(app: FastifyInstance, store: ChatStore,
  requireSession: (request: FastifyRequest) => Promise<{ userId: string }>,
  hasSession: (request: FastifyRequest) => Promise<boolean>, authHandler: AuthHandler, enabled: boolean) {
  const changes = new Set<string>();
  app.get(`${path}/status`, async (request) => {
    const { userId } = await requireSession(request);
    return enabled ? store.passwordTwoFactorStatus(userId) : { available: false, enabled: false };
  });
  if (!enabled) return;

  function settings(target?: string) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const { userId } = await requireSession(request);
      if (changes.has(userId)) throw new RequestError(409, "A change is already in progress. Try again in a moment.");
      changes.add(userId);
      try {
        const status = await store.passwordTwoFactorStatus(userId);
        if (!status.available) throw new RequestError(403, "Password two-factor authentication requires a password sign-in method.");
        if (target === verifyTotpPath && status.enabled) throw new RequestError(409, "Two-factor authentication is already enabled.");
        return await authHandler(request, reply, target);
      } finally {
        changes.delete(userId);
      }
    };
  }

  async function verify(request: FastifyRequest, reply: FastifyReply) {
    if (await hasSession(request)) throw new RequestError(409, "You are already signed in.");
    return authHandler(request, reply);
  }

  app.post(`${path}/enable`, { schema: passwordBody }, settings());
  app.post(confirmTwoFactorSetupPath, { schema: totpBody }, settings(verifyTotpPath));
  app.post(`${path}/generate-backup-codes`, { schema: passwordBody }, settings());
  app.post(`${path}/disable`, { schema: passwordBody }, settings());
  app.post(verifyTotpPath, { schema: totpBody }, verify);
  app.post(verifyRecoveryCodePath, { schema: recoveryCodeBody }, verify);
}
