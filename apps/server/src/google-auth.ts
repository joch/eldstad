import { AsyncLocalStorage } from "node:async_hooks";
import type { Account, BetterAuthOptions } from "better-auth";
import { addOAuthServerContext, APIError, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { joinCookie, stageProviderJoin } from "./provider-join.js";
import type { ExternalWorkspaceAccount } from "./store-signup.js";
import { googleNonce, nativeGoogle } from "./native-google.js";
import type { Pool } from "pg";
import type { ChatUser, NativeGoogleStart, NativeGoogleResult } from "@eldstad/protocol";
import { chatReturnDestination } from "./public-origin.js";
import { browserSignInMethod } from "./sign-in-methods.js";
import { normalizeSignupDomain } from "./signup-domains.js";
import type { SignupChallenge } from "./signup-challenge.js";
import { guestInvitePattern, RequestError, SignupDomainError, type ChatStore } from "./store.js";

const callbackPath = "/api/auth/callback/google";
type Callback = { identity?: ExternalWorkspaceAccount };
const verifiedCallback = new AsyncLocalStorage<Callback>();
const joinState = new AsyncLocalStorage<{ token?: string }>();
const invitePattern = /^eld_(?:inv|link|guest)_[A-Za-z0-9_-]{43}$/;

export function readGoogleConfig(env: NodeJS.ProcessEnv) {
  const clientId = env.ELDSTAD_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.ELDSTAD_GOOGLE_CLIENT_SECRET?.trim();
  const domain = env.ELDSTAD_GOOGLE_ALLOWED_DOMAIN?.trim();
  const hd = domain ? normalizeSignupDomain(domain) : undefined;
  if (domain && !hd) throw new Error("Set ELDSTAD_GOOGLE_ALLOWED_DOMAIN to a single Google Workspace domain.");
  if (!clientId && !clientSecret && !hd) return undefined;
  if (!clientId || !clientSecret) throw new Error("Set both ELDSTAD_GOOGLE_CLIENT_ID and ELDSTAD_GOOGLE_CLIENT_SECRET.");
  return { clientId, clientSecret, hd };
}

async function omitGoogleTokens<T extends Partial<Account>>(account: T) {
  if (account.providerId !== "google") return undefined;
  return { data: { ...account, accessToken: null, refreshToken: null, idToken: null,
    accessTokenExpiresAt: null, refreshTokenExpiresAt: null } };
}

export function googleAuthOptions(config: NonNullable<ReturnType<typeof readGoogleConfig>>, store: ChatStore): BetterAuthOptions {
  return {
    onAPIError: { errorURL: "/?googleError=1" },
    account: { accountLinking: { disableImplicitLinking: true }, updateAccountOnSignIn: false },
    databaseHooks: { account: { create: { before: omitGoogleTokens }, update: { before: omitGoogleTokens } } },
    hooks: { before: createAuthMiddleware(async (context) => {
      const join = joinState.getStore();
      if (join && context.path === "/sign-in/social") await addOAuthServerContext({ googleJoin: join });
    }) },
    socialProviders: { google: {
      ...config, disableSignUp: true, prompt: "select_account", includeGrantedScopes: false,
      mapProfileToUser: ({ email, email_verified, hd, sub }) => ({
        googleSubject: sub,
        // Google is authoritative for Gmail and addresses managed by Google Workspace.
        googleOwnsEmail: email_verified === true && (email?.toLowerCase().endsWith("@gmail.com")
          || (typeof hd === "string" && hd.length > 0)),
      }),
      async getAccountFields(_tokens, profile) {
        // Better Auth checks the ID token's hd. Secondary addresses can still
        // differ, so check the verified email before all three OAuth intents.
        const email = profile.email?.trim().toLowerCase();
        const validEmail = email && email.length <= 254 && /^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u.test(email);
        if (config.hd && (profile.emailVerified !== true || !validEmail || !email.endsWith("@" + config.hd))) {
          throw new APIError("FORBIDDEN", { code: "domain_not_allowed" });
        }
        if (!await store.allowsSignInMethod("google")) throw new APIError("FORBIDDEN", { code: "join_unavailable" });
        const oauth = await getOAuthState();
        if (oauth?.link && !await store.hasActiveWorkspaceMembership(oauth.link.userId)) {
          throw new APIError("FORBIDDEN", { code: "join_unavailable" });
        }
        const join = oauth?.serverContext?.googleJoin as { token?: string } | undefined;
        const callback = verifiedCallback.getStore();
        if (!join && (!callback || oauth?.link)) return undefined;
        if (!("googleOwnsEmail" in profile) || profile.googleOwnsEmail !== true || !validEmail) {
          if (!join) return undefined;
          throw new APIError("FORBIDDEN", { code: "email_unverified" });
        }
        const googleSubject = "googleSubject" in profile && profile.googleSubject;
        if (typeof googleSubject !== "string" || !googleSubject || googleSubject.length > 255) {
          throw new APIError("FORBIDDEN", { code: "join_unavailable" });
        }
        const name = Array.from((profile.name ?? "").replace(/[\p{Cc}\p{Cs}]/gu, "").trim()).slice(0, 80).join("")
          || Array.from(email.split("@")[0]).slice(0, 80).join("");
        const identity = { email, name, providerId: "google", subject: googleSubject };
        if (!join) {
          // Let Better Auth finish normal sign-in first. Never stage a join on
          // an invalid OAuth response, a link, or a failed session check.
          if (callback) callback.identity = identity;
          return undefined;
        }
        try {
          if (join.token?.startsWith("eld_inv_") && await store.canJoinWithExternalIdentity(join.token)
              && !await store.canAcceptWorkspaceInvite(join.token, email)) {
            throw new APIError("FORBIDDEN", { code: "email_mismatch" });
          }
          // Let Better Auth issue its usual session after the membership and identity commit.
          await store.joinWorkspaceWithExternalIdentity(identity, join.token);
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          throw new APIError("FORBIDDEN", { code: error instanceof SignupDomainError ? "domain_not_allowed" : "join_unavailable" });
        }
        return undefined;
      },
    } },
  };
}

export function isGoogleCallback(request: FastifyRequest) {
  return request.method === "GET" && request.url.split("?", 1)[0] === callbackPath;
}

type GoogleStart = { native?: NativeGoogleStart; intent: "signin" | "join" | "link"; token?: string; returnTo?: string; challengeToken?: string };
type AuthHandler = { handler: (request: Request) => Promise<Response> };

function redirectForCallback(location: string | null, origin: string): string {
  const url = location && URL.parse(location, origin);
  if (!url || url.origin !== origin) return "/?googleError=1";
  const error = url.searchParams.get("error");
  if (error) {
    const publicCode = error === "account_not_linked" || error === "signup_disabled" ? "link_required"
      : error === "email_does_not_match" ? "email_mismatch"
      : ["email_mismatch", "email_unverified", "join_unavailable", "domain_not_allowed"].includes(error) ? error : "1";
    url.searchParams.delete("error");
    url.searchParams.delete("error_description");
    url.searchParams.set("googleError", publicCode);
  }
  return url.pathname + url.search + url.hash;
}

function forwardCookies(response: Response, reply: FastifyReply) {
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.header("Set-Cookie", cookies);
}

export function registerGoogleAuth(app: FastifyInstance, auth: AuthHandler, store: ChatStore, origin: string, google: ReturnType<typeof readGoogleConfig>, pool: Pool,
  currentUser: (request: FastifyRequest) => Promise<ChatUser | null>, signupChallenge?: SignupChallenge) {
  app.get("/api/auth/google/status", async (request) => {
    const user = await currentUser(request);
    if (!user) throw new RequestError(401, "Sign in to continue.");
    const available = Boolean(google) && await store.allowsSignInMethod("google");
    return { available, linked: available && await store.hasGoogleAccount(user.id) };
  });

  if (!google) return;
  app.post<{ Body: GoogleStart }>("/api/auth/google/start", {
    bodyLimit: 4_096,
    schema: { body: { type: "object", required: ["intent"], additionalProperties: false, properties: {
      native: { type: "object", required: ["state", "challenge"], additionalProperties: false,
        properties: { state: googleNonce, challenge: googleNonce } },
      intent: { type: "string", enum: ["signin", "join", "link"] },
      token: { type: "string", pattern: invitePattern.source },
      returnTo: { type: "string", maxLength: 2_048 },
      challengeToken: { type: "string", minLength: 1, maxLength: 2048 },
    } } },
  }, async (request, reply) => {
    const { intent, token, returnTo } = request.body;
    if (await store.needsWorkspaceSetup()) throw new RequestError(404, "Google sign-in is unavailable.");
    if (!await store.allowsSignInMethod("google")) throw new RequestError(403, "Google sign-in is disabled for the workspace.");
    if (token && intent !== "join") throw new RequestError(400, "Open the invitation to join with Google.");
    const user = await currentUser(request);
    if (intent === "link" && !user) throw new RequestError(401, "Sign in to connect Google.");
    if (intent !== "link" && user) throw new RequestError(409, "You are already signed in.");
    if (intent === "link" && user && await store.hasGoogleAccount(user.id)) throw new RequestError(409, "Google is already connected.");
    if (intent === "join" && !await store.canJoinWithExternalIdentity(token)) {
      throw new RequestError(404, token ? "This invitation is unavailable or has expired." : "This workspace requires an invitation.");
    }
    if (intent === "join" && (!token || token.startsWith("eld_link_"))) await signupChallenge?.verify(request.body.challengeToken);

    const destination = intent === "join" ? new URL("/", origin) : chatReturnDestination(returnTo, origin);
    destination.searchParams.delete("googleError");
    destination.searchParams.delete("providerJoin");
    const errorURL = intent === "join" ? new URL(token && guestInvitePattern.test(token) ? "/guest-join" : token ? "/join" : "/signup", origin) : destination;
    if (token) errorURL.hash = token;
    const headers = fromNodeHeaders(request.headers);
    headers.delete("content-length");
    const authRequest = new Request(new URL(intent === "link" ? "/api/auth/link-social" : "/api/auth/sign-in/social", origin), {
      method: "POST", headers, body: JSON.stringify({
        provider: "google", callbackURL: destination.href, errorCallbackURL: errorURL.href,
        disableRedirect: true, ...(intent === "link" && { loginHint: user?.email }),
      }),
    });
    const response = intent === "join" ? await joinState.run({ token }, () => auth.handler(authRequest)) : await auth.handler(authRequest);
    if (!response.ok) {
      if (response.status === 429) {
        const retryAfter = response.headers.get("X-Retry-After");
        if (retryAfter) reply.header("X-Retry-After", retryAfter);
        throw new RequestError(429, "Try again in a moment.");
      }
      if (response.status === 401) throw new RequestError(401, "Sign in again to connect Google.");
      throw new RequestError(400, "Could not start Google sign-in. Try again.");
    }
    const { url } = await response.json() as { url: string };
    forwardCookies(response, reply);
    return request.body.native ? native.start(url, request.body.native, user?.id) : { url };
  });

  async function complete(request: FastifyRequest, reply: FastifyReply, callback: string) {
    if (!await store.allowsSignInMethod("google")) return "/?googleError=1";
    const headers = fromNodeHeaders(request.headers);
    headers.delete("content-length");
    headers.delete("content-type");
    const authRequest = new Request(new URL(callback, origin), { headers });
    const verified: Callback = {};
    const response = await verifiedCallback.run(verified, () => browserSignInMethod.run("google", () => auth.handler(authRequest)));
    forwardCookies(response, reply);
    const redirect = redirectForCallback(response.headers.get("Location"), origin);
    const destination = new URL(redirect, origin);
    const providerError = URL.parse(response.headers.get("Location") ?? "", origin)?.searchParams.get("error");
    if (!verified.identity || (providerError !== "signup_disabled" && providerError !== "account_not_linked")
        || destination.searchParams.get("googleError") !== "link_required") {
      return redirect;
    }
    destination.searchParams.delete("googleError");
    try {
      const join = await stageProviderJoin(store, { origin, google }, verified.identity, "Google", destination.pathname + destination.search);
      const cookie = joinCookie(origin);
      reply.header("Set-Cookie", cookie.name + "=" + join.secret + "; Path=/; HttpOnly; SameSite=Lax; Max-Age="
        + cookie.options.maxAge + (cookie.options.secure ? "; Secure" : ""));
      return join.url;
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      return error instanceof SignupDomainError ? "/?googleError=domain_not_allowed" : redirect;
    }
  }

  const native = nativeGoogle(app, pool, origin, async (request, reply, callback, userId): Promise<NativeGoogleResult> => {
    if ((await currentUser(request))?.id !== userId) return { error: "failed" };
    const url = await complete(request, reply, callback);
    const error = new URL(url, origin).searchParams.get("googleError");
    return error ? { error } : { url };
  });

  app.get(callbackPath, async (request, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    if (await native.callback(request, reply)) return reply;
    return reply.redirect(await complete(request, reply, request.url));
  });
}
