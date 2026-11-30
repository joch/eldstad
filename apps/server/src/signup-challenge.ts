import { createHash } from "node:crypto";
import { workspaceSignupChallengeAction } from "@eldstad/protocol";
import { RequestError } from "./request-error.js";

export type SignupChallenge = {
  siteKey: string;
  verify: (token: string | undefined) => Promise<void>;
};

const verifyUrl = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const replayWindowMs = 5 * 60_000;
const maxRememberedTokens = 10_000;

export function readSignupChallenge(env: NodeJS.ProcessEnv, hostname: string): SignupChallenge | undefined {
  const siteKey = env.ELDSTAD_TURNSTILE_SITE_KEY?.trim();
  const secret = env.ELDSTAD_TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey && !secret) return;
  if (!siteKey || !secret) throw new Error("Set both ELDSTAD_TURNSTILE_SITE_KEY and ELDSTAD_TURNSTILE_SECRET_KEY.");

  const pending = new Set<string>();
  const redeemed = new Map<string, number>();
  return {
    siteKey,
    async verify(token) {
      const rejected = () => new RequestError(403, "Complete the signup verification and try again.");
      if (!token || token.length > 2048) throw rejected();
      const digest = createHash("sha256").update(token).digest("base64url");
      const now = Date.now();
      for (const [key, until] of redeemed) {
        if (until > now) break;
        redeemed.delete(key);
      }
      if (pending.has(digest) || redeemed.has(digest)) throw rejected();
      if (pending.size >= 16 || redeemed.size + pending.size >= maxRememberedTokens) {
        throw new RequestError(503, "Signup verification is busy. Try again.");
      }
      pending.add(digest);
      let result: { success?: boolean; action?: string; hostname?: string } | null;
      try {
        const response = await fetch(verifyUrl, {
          method: "POST",
          body: new URLSearchParams({ secret, response: token }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error("Signup verification request failed.");
        result = await response.json() as typeof result;
      } catch {
        throw new RequestError(503, "Signup verification is temporarily unavailable. Try again.");
      } finally {
        pending.delete(digest);
      }
      if (result?.success !== true || result.action !== workspaceSignupChallengeAction || result.hostname !== hostname) throw rejected();
      redeemed.set(digest, Date.now() + replayWindowMs);
    },
  };
}
