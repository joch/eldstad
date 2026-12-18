import { randomBytes, randomUUID } from "node:crypto";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { ProviderJoin, ProviderJoinResult } from "@eldstad/protocol";
import { z } from "zod";
import { chatReturnDestination } from "./public-origin.js";
import { browserSignInMethod } from "./sign-in-methods.js";
import type { SignupChallenge } from "./signup-challenge.js";
import { RequestError, type ChatStore } from "./store.js";
import type { ExternalWorkspaceAccount } from "./store-signup.js";

type Config = { origin: string; google?: { clientId: string; hd?: string }; signupChallenge?: SignupChallenge };
type Pending = {
  preview: ProviderJoin;
  identity: ExternalWorkspaceAccount;
  workspaceId: string;
  returnTo: string;
  clientId?: string;
  hd?: string;
};

export function joinCookie(origin: string) {
  const secure = origin.startsWith("https:");
  return { name: (secure ? "__Host-" : "") + "eldstad_provider_join",
    options: { secure, httpOnly: true, sameSite: "lax" as const, path: "/", maxAge: 300 } };
}

// The browser holds an opaque secret. The confirmation ID also ties consent to
// the account displayed in this tab if a later callback replaces the cookie.
export async function stageProviderJoin(store: ChatStore, config: Config, identity: ExternalWorkspaceAccount,
  providerName: string, returnTo: string) {
  const workspace = await store.previewExternalSignup(identity);
  const provider = identity.revision ? "company" : "google";
  const destination = chatReturnDestination(returnTo, config.origin);
  destination.searchParams.delete("providerJoin");
  const pending: Pending = {
    identity, workspaceId: workspace.id, returnTo: destination.pathname + destination.search,
    preview: { confirmationId: randomUUID(), provider, providerName, workspaceName: workspace.name,
      email: identity.email, name: identity.name },
    ...(provider === "google" && { clientId: config.google?.clientId, hd: config.google?.hd }),
  };
  const secret = randomBytes(32).toString("base64url");
  await store.saveProviderJoin(config.origin + ":" + secret, JSON.stringify(pending));
  return { secret, url: "/?providerJoin=" + provider };
}

export function providerJoinPlugin(store: ChatStore, config: Config) {
  const cookie = joinCookie(config.origin);
  const failed = () => new APIError("FORBIDDEN", { message: "Could not join this workspace. Start again or ask for an invitation." });
  async function read(secret: string | null | undefined) {
    const key = config.origin + ":" + secret;
    const raw = secret && await store.providerJoin(key);
    if (!raw) throw failed();
    const pending = JSON.parse(raw) as Pending;
    if (pending.preview.provider === "google" && (!config.google || config.google.clientId !== pending.clientId
      || config.google.hd !== pending.hd)) throw failed();
    return { key, pending };
  }
  return {
    id: "eldstad-provider-join",
    endpoints: {
      previewProviderJoin: createAuthEndpoint("/provider-join", { method: "GET" }, async (ctx) => {
        const { pending } = await read(ctx.getCookie(cookie.name));
        return ctx.json(pending.preview);
      }),
      confirmProviderJoin: createAuthEndpoint("/provider-join", { method: "POST",
        body: z.strictObject({ confirmationId: z.uuid(), challengeToken: z.string().min(1).max(2048).optional() }),
      }, async (ctx) => {
        const { key, pending } = await read(ctx.getCookie(cookie.name));
        if (pending.preview.confirmationId !== ctx.body.confirmationId) throw failed();
        const current = await getSessionFromCtx(ctx, { disableRefresh: true });
        if (current && await store.isBrowserSessionAllowed(current.user.id, current.session.oidcProviderId)) throw failed();
        try {
          await config.signupChallenge?.verify(ctx.body.challengeToken);
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          throw new APIError(error.statusCode === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", { message: error.message });
        }
        if (!await store.providerJoin(key, true)) throw failed();
        ctx.setCookie(cookie.name, "", { ...cookie.options, maxAge: 0 });
        const { identity, workspaceId } = pending;
        let userId;
        try {
          userId = await store.confirmExternalSignup(identity, workspaceId);
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          throw failed();
        }
        const adapter = ctx.context.internalAdapter;
        const user = await adapter.findUserById(userId);
        const session = identity.revision
          ? await adapter.createSession(userId, false, { oidcProviderId: identity.providerId })
          : await browserSignInMethod.run("google", () => adapter.createSession(userId));
        if (!user || !session || (identity.revision && (!("oidcProviderId" in session) || session.oidcProviderId !== identity.providerId))) throw failed();
        await setSessionCookie(ctx, { user, session });
        return ctx.json({ url: pending.returnTo } satisfies ProviderJoinResult);
      }),
    },
  };
}
