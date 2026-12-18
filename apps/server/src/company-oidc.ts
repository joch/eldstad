import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { expireCookie, setSessionCookie } from "better-auth/cookies";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { joinCookie, stageProviderJoin } from "./provider-join.js";
import { discoverOidcProvider, finishOidcAuthorization, normalizeOidcIssuer, startOidcAuthorization } from "./oidc-provider.js";
import { chatReturnDestination } from "./public-origin.js";
import type { SignInCapabilities } from "./sign-in-methods.js";
import type { SignupChallenge } from "./signup-challenge.js";
import { guestInvitePattern, RequestError, SignupDomainError, type ChatStore, type CompanyOidcRecord } from "./store.js";

const providerPath = "/api/workspace/company-sso";
const startPath = "/api/auth/company-sso/start";
const statusPath = "/api/auth/company-sso/status";
const callbackPath = "/api/auth/company-sso/callback";
const invitePattern = /^eld_(?:inv|link|guest)_[A-Za-z0-9_-]{43}$/;
const startSchema = z.strictObject({
  intent: z.enum(["signin", "join", "link", "test"]), token: z.string().regex(invitePattern).optional(), returnTo: z.string().max(2048).optional(),
  challengeToken: z.string().min(1).max(2048).optional(),
});

type PendingOidc = Pick<z.infer<typeof startSchema>, "intent" | "token"> & {
  revision: string; nonce: string; verifier: string; returnTo: string;
  source?: { userId: string; sessionId: string };
};
type Config = { origin: string; secret: string; signupChallenge?: SignupChallenge } & SignInCapabilities;
type CallbackResult = "linked" | "tested" | "failed" | "domain_not_allowed";

function companyCookie(context: Parameters<typeof getSessionFromCtx>[0]["context"]) {
  return context.createAuthCookie("company_sso", { maxAge: 600 });
}

export function isCompanyOidcCallback(request: FastifyRequest): boolean {
  return request.method === "GET" && request.url.split("?", 1)[0] === callbackPath;
}

async function discover(provider: CompanyOidcRecord, secret: string) {
  return discoverOidcProvider({ issuer: provider.issuer, clientId: provider.client_id,
    clientSecret: await symmetricDecrypt({ key: secret, data: provider.client_secret }) });
}

function callbackDestination(pending: PendingOidc, origin: string, result?: CallbackResult) {
  const destination = new URL(pending.returnTo, origin);
  if (pending.intent === "join" && (result === "failed" || result === "domain_not_allowed")) {
    destination.pathname = pending.token && guestInvitePattern.test(pending.token) ? "/guest-join" : pending.token ? "/join" : "/signup";
    destination.hash = pending.token ?? "";
  }
  if (pending.intent === "link" || pending.intent === "test") {
    destination.searchParams.set("settings", pending.intent === "test" ? "signin" : "security");
  }
  if (result) destination.searchParams.set("sso", result);
  return destination.pathname + destination.search + destination.hash;
}

export function companyOidcPlugin(store: ChatStore, config: Config) {
  return {
    id: "eldstad-company-oidc",
    rateLimit: [{ pathMatcher: (path: string) => path === "/company-sso/start", window: 60, max: 20 }],
    endpoints: {
      startCompanyOidc: createAuthEndpoint("/company-sso/start", { method: "POST", body: startSchema }, async (ctx) => {
        const { intent, returnTo, token } = ctx.body;
        if (token && intent !== "join") throw new APIError("BAD_REQUEST", { message: "Open the invitation link to join." });
        const session = await getSessionFromCtx(ctx, { disableRefresh: true });
        const active = session && await store.isBrowserSessionAllowed(session.user.id, session.session.oidcProviderId);
        if ((intent === "link" || intent === "test") && !active) {
          throw new APIError("UNAUTHORIZED", { message: "Sign in to connect a company account." });
        }
        if ((intent === "signin" || intent === "join") && active) throw new APIError("CONFLICT", { message: "You are already signed in." });
        let provider;
        try {
          provider = intent === "test" && session ? await store.ownerCompanyOidc(session.user.id) : await store.companyOidc();
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          throw new APIError("FORBIDDEN", { message: "Only workspace owners can test company sign-in." });
        }
        if (!provider || (intent !== "test" && !provider.tested_by)) {
          throw new APIError("NOT_FOUND", { message: "Company sign-in is unavailable." });
        }
        if (intent !== "test" && !await store.allowsSignInMethod("companySso")) {
          throw new APIError("FORBIDDEN", { message: "Company sign-in is disabled for the workspace." });
        }
        if (intent === "join" && !await store.canJoinWithExternalIdentity(token)) {
          throw new APIError("NOT_FOUND", { message: "This invitation is unavailable or the workspace requires an invitation." });
        }
        if (intent === "join" && (!token || token.startsWith("eld_link_")) && config.signupChallenge) {
          try {
            await config.signupChallenge.verify(ctx.body.challengeToken);
          } catch (error) {
            if (!(error instanceof RequestError)) throw error;
            throw new APIError(error.statusCode === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", { message: error.message });
          }
        }
        let authorization;
        try {
          authorization = await startOidcAuthorization(await discover(provider, config.secret), config.origin + callbackPath);
        } catch {
          throw new APIError("BAD_GATEWAY", { message: "Could not reach the company identity provider. Try again." });
        }
        const destination = chatReturnDestination(intent === "join" ? undefined : returnTo, config.origin);
        destination.searchParams.delete("sso");
        destination.searchParams.delete("providerJoin");
        const pending: PendingOidc = { intent, token, revision: provider.revision, nonce: authorization.nonce,
          verifier: authorization.verifier, returnTo: destination.pathname + destination.search,
          ...((intent === "link" || intent === "test") && session && { source: { userId: session.user.id, sessionId: session.session.id } }),
        };
        await store.saveCompanyOidcState(authorization.state, JSON.stringify(pending));
        const cookie = companyCookie(ctx.context);
        await ctx.setSignedCookie(cookie.name, authorization.state, ctx.context.secret, cookie.attributes);
        return ctx.json({ url: authorization.url });
      }),
      finishCompanyOidc: createAuthEndpoint("/company-sso/callback", { method: "GET" }, async (ctx) => {
        const cookie = companyCookie(ctx.context);
        const state = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
        const url = ctx.request ? new URL(ctx.request.url) : undefined;
        if (!state || url?.searchParams.get("state") !== state) throw ctx.redirect("/?sso=failed");
        const raw = await store.takeCompanyOidcState(state);
        expireCookie(ctx, cookie);
        if (!raw || !url) throw ctx.redirect("/?sso=failed");
        const pending = JSON.parse(raw) as PendingOidc;
        let result: CallbackResult | undefined;
        let confirmation: string | undefined;
        try {
          const provider = await store.companyOidc();
          if (!provider || provider.revision !== pending.revision
              || (pending.intent !== "test" && (!provider.tested_by || !await store.allowsSignInMethod("companySso")))) {
            throw new Error("Company sign-in was changed before the callback completed.");
          }
          const identity = await finishOidcAuthorization(await discover(provider, config.secret), url, { ...pending, state });
          if (pending.source) {
            const session = await getSessionFromCtx(ctx, { disableRefresh: true });
            if (!session || session.session.id !== pending.source.sessionId || session.user.id !== pending.source.userId
                || !await store.isBrowserSessionAllowed(session.user.id, session.session.oidcProviderId)) throw new Error("Session expired.");
            await store.linkCompanyOidc(session.user.id, session.session.id, provider, identity, pending.intent === "test");
            result = pending.intent === "test" ? "tested" : "linked";
          } else {
            let userId;
            if (pending.intent === "signin") userId = await store.findCompanyOidcUser(provider.id, identity.subject);
            if (!userId) {
              if (identity.emailVerified !== true && !pending.token?.startsWith("eld_inv_")) throw new Error("Email ownership required.");
              const name = Array.from((identity.name ?? "").replace(/[\p{Cc}\p{Cs}]/gu, "").trim()).slice(0, 80).join("")
                || Array.from(identity.email.split("@")[0]).slice(0, 80).join("");
              const account = { name, email: identity.email, subject: identity.subject, providerId: provider.id, revision: provider.revision };
              if (pending.intent === "join") userId = await store.joinWorkspaceWithExternalIdentity(account, pending.token);
              else if (pending.intent === "signin") {
                const join = await stageProviderJoin(store, { origin: config.origin }, account, provider.name, pending.returnTo);
                const cookie = joinCookie(config.origin);
                ctx.setCookie(cookie.name, join.secret, cookie.options);
                confirmation = join.url;
              }
            }
            if (!userId && !confirmation) throw new Error("Company sign-in failed.");
            if (userId) {
              const user = await ctx.context.internalAdapter.findUserById(userId);
              const session = user && await ctx.context.internalAdapter.createSession(userId, false, { oidcProviderId: provider.id });
              if (!user || !session || !("oidcProviderId" in session) || session.oidcProviderId !== provider.id) {
                throw new Error("Could not create a company session.");
              }
              await setSessionCookie(ctx, { user, session });
            }
          }
        } catch (error) {
          result = error instanceof SignupDomainError ? "domain_not_allowed" : "failed";
        }
        throw ctx.redirect(confirmation ?? callbackDestination(pending, config.origin, result));
      }),
    },
  };
}

type RequireSession = (request: FastifyRequest) => Promise<{ userId: string }>;
type AuthHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type ProviderInput = { name: string; issuer: string; clientId: string; clientSecret?: string };
const schema = (properties: object, required: string[]) => ({ body: { type: "object", properties, required, additionalProperties: false } });
const str = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });

export function registerCompanyOidc(app: FastifyInstance, store: ChatStore, config: Config, requireSession: RequireSession, auth: AuthHandler) {
  const callbackUrl = config.origin + callbackPath;
  app.post(startPath, auth);
  app.get(callbackPath, (request, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    return auth(request, reply);
  });
  app.get(statusPath, async (request) => {
    const { userId } = await requireSession(request);
    const provider = await store.companyOidc();
    if (!provider?.tested_by || !await store.allowsSignInMethod("companySso")) return { available: false, linked: false };
    return { available: true, linked: await store.hasCompanyOidcAccount(userId, provider.id), name: provider.name };
  });
  app.get(providerPath, async (request) => ({ callbackUrl, ...await store.companyOidcSettings((await requireSession(request)).userId, config.passkey) }));
  app.put<{ Body: ProviderInput }>(providerPath, { schema: schema({ name: str(80), issuer: str(2048), clientId: str(256), clientSecret: str(4096) }, ["name", "issuer", "clientId"]) },
    async (request, reply) => {
      const { userId } = await requireSession(request);
      const current = await store.ownerCompanyOidc(userId);
      const name = request.body.name.trim();
      const clientId = request.body.clientId.trim();
      if (!name || !clientId || /[\p{Cc}\p{Cs}]/u.test(name + clientId)) throw new RequestError(400, "Enter a provider name and client ID.");
      let issuer: string;
      try { issuer = normalizeOidcIssuer(request.body.issuer); }
      catch { throw new RequestError(400, "Enter a public HTTPS issuer URL."); }
      const sameIdentity = current?.issuer === issuer && current?.client_id === clientId;
      const providedSecret = request.body.clientSecret;
      if (current?.required && (!sameIdentity || providedSecret !== undefined)) {
        throw new RequestError(409, "Make company sign-in optional before editing the connection.");
      }
      if (!sameIdentity && !providedSecret) throw new RequestError(400, "Enter the connection’s client secret.");
      if (providedSecret !== undefined || !sameIdentity) {
        try { await discoverOidcProvider({ issuer, clientId, clientSecret: providedSecret! }); }
        catch { throw new RequestError(400, "Could not validate OIDC discovery metadata at this issuer."); }
      }
      const clientSecret = providedSecret === undefined ? undefined : await symmetricEncrypt({ key: config.secret, data: providedSecret });
      await store.saveCompanyOidc(userId, { name, issuer, client_id: clientId, client_secret: clientSecret }, current?.revision, config);
      return reply.code(200).send({ callbackUrl, ...await store.companyOidcSettings(userId, config.passkey) });
    });
  app.patch<{ Body: { required: boolean; emergencyOwnerId?: string } }>(providerPath, {
    schema: schema({ required: { type: "boolean" }, emergencyOwnerId: str(128) }, ["required"]),
  }, async (request, reply) => {
    const { userId } = await requireSession(request);
    await store.setCompanyOidcRequired(userId, request.body.required, config.passkey, request.body.emergencyOwnerId);
    return reply.code(200).send({ callbackUrl, ...await store.companyOidcSettings(userId, config.passkey) });
  });
  app.delete(providerPath, async (request, reply) => {
    await store.removeCompanyOidc((await requireSession(request)).userId, config);
    return reply.code(204).send();
  });
}
