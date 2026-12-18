import { once } from "node:events";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { passkey } from "@better-auth/passkey";
import { attachmentMaxPerMessage, forumPostTitleMaxLength, type ChatUser, type MarkReadInput, type SendMessageInput } from "@eldstad/protocol";
import fastifyStatic from "@fastify/static";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { fromNodeHeaders } from "better-auth/node";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { type Pool } from "pg";
import { providerJoinPlugin } from "./provider-join.js";
import { registerActivityRoutes } from "./activity.js";
import { createAgentEvents } from "./agent-events.js";
import { agentOAuthAuthorizePath, agentOAuthLoginPath, createAgentOAuthProvider } from "./agent-oauth-provider.js";
import { registerAgentOAuthRoutes } from "./agent-oauth-routes.js";
import { registerAgentRoutes } from "./agents.js";
import { readAiProviders } from "./ai-providers.js";
import { readApplePushConfig } from "./apns.js";
import { registerAttachmentRoutes } from "./attachments.js";
import { createAttachmentStorage } from "./attachment-storage.js";
import { registerBrowserSecurity } from "./browser-security.js";
import { registerBuiltInAgentRoutes, runBuiltInAgentWorker, runScheduledChannelAgentWorker } from "./built-in-agents.js";
import { mcpOAuthCallbackPath, personalMcpOAuthCallbackPath } from "./built-in-agent-oauth.js";
import { createChannelDeltaBatches, type ChannelDeltaResult } from "./channel-delta-batches.js";
import { companyOidcPlugin, isCompanyOidcCallback, registerCompanyOidc } from "./company-oidc.js";
import { createChannelEventListener } from "./channel-event-listener.js";
import { createChannelEventStreams } from "./channel-event-streams.js";
import { createWorkspaceEventUpdates } from "./workspace-event-updates.js";
import { forumTagIdsSchema, registerChannelRoutes } from "./channels.js";
import { registerChannelSupportWorkflowRoutes } from "./channel-support-workflows.js";
import { registerChannelAgentWorkflowRoutes } from "./channel-agent-workflows.js";
import { createChatReadLimiter } from "./chat-read-limiter.js";
import { createChatTyping, registerChatTyping } from "./chat-typing.js";
import { registerComposerDrafts } from "./composer-drafts.js";
import { registerFederationHome } from "./federation-home.js";
import { parseFederationPeers, registerFederationPeer } from "./federation-peer.js";
import { registerManagedFederation } from "./managed-federation.js";
import { ManagedFederationError, ManagedFederationTransport, readFederationTrust } from "./managed-federation-transport.js";
import { googleAuthOptions, isGoogleCallback, readGoogleConfig, registerGoogleAuth } from "./google-auth.js";
import { registerGuestChatRoutes } from "./guest-chat.js";
import { registerGuestInviteRoutes } from "./guest-invites.js";
import { registerMessageActions } from "./message-actions.js";
import { registerLinkPreviews } from "./link-previews.js";
import { messageReferenceSchema } from "./message-reference-schema.js";
import { registerModerationRoutes } from "./moderation.js";
import { registerNativePushRoutes } from "./native-push.js";
import { createGuestSignupMailer, createPasswordResetMailer, createWorkspaceInvitationMailer, createWorkspaceSignupMailer, readPasswordResetMailConfig } from "./password-reset-mail.js";
import { bindPasswordProof, confirmTwoFactorSetupPath, passwordAttempt, passwordProofField, passwordTwoFactor,
  registerPasswordTwoFactor, verifyRecoveryCodePath, verifyTotpPath, type PasswordAttempt } from "./password-two-factor.js";
import { personalAgentContext, readPersonalAgentProvider, registerPersonalAgentRoutes, requirePersonalAgentProvider,
  runPersonalAgentWorker } from "./personal-agent.js";
import { registerPersonalAgentConnectorRoutes } from "./personal-agent-connectors.js";
import { PersonalAgentStore } from "./personal-agent-store.js";
import { registerProfileRoutes } from "./profile.js";
import { isLoopback, readPublicOrigin } from "./public-origin.js";
import { createReleaseUpdateCheck, releaseVersion } from "./release-updates.js";
import { unavailable } from "./request-error.js";
import { registerSearchRoutes } from "./search.js";
import { connect, migrate, RequestError, type ChannelLinkKind, type ChatStore } from "./store.js";
import { readPushConfig, registerPushRoutes, runPushWorker } from "./web-push.js";
import { registerDecisions } from "./decisions.js";
import { registerIncomingWebhooks, webhookUrl } from "./webhooks.js";
import { registerWorkspaceRoutes } from "./workspace.js";
import { readWorkspacePushRelayUrl, WorkspacePushRelay } from "./workspace-push-relay.js";
import { browserSignInMethod } from "./sign-in-methods.js";
import { readSignupChallenge } from "./signup-challenge.js";

const demoPassword = "eldstad-demo-password";

function readPositiveInteger(name: string): number | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return number;
}

function getConfig() {
  const { DATABASE_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL, APP_ASSET_DIR, ELDSTAD_DEMO, ELDSTAD_SETUP_TOKEN } = process.env;
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required.");
  if (!BETTER_AUTH_SECRET || BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
  }
  const base = readPublicOrigin(BETTER_AUTH_URL);
  const hostname = base.hostname.replace(/^\[|\]$/g, "");
  const demo = ELDSTAD_DEMO === "true";
  if (demo && !isLoopback(base.hostname)) throw new Error("Demo accounts require a loopback BETTER_AUTH_URL.");
  if (ELDSTAD_SETUP_TOKEN && (ELDSTAD_SETUP_TOKEN.length < 32 || ELDSTAD_SETUP_TOKEN.length > 256)) {
    throw new Error("ELDSTAD_SETUP_TOKEN must contain between 32 and 256 characters.");
  }
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be between 0 and 65535.");
  const invitationEmailTransport = process.env.ELDSTAD_WORKSPACE_INVITE_EMAIL_TRANSPORT || "auto";
  if (invitationEmailTransport !== "auto" && invitationEmailTransport !== "dash") {
    throw new Error("ELDSTAD_WORKSPACE_INVITE_EMAIL_TRANSPORT must be auto or dash.");
  }
  return {
    connection: DATABASE_URL, secret: BETTER_AUTH_SECRET, origin: base.origin, assets: APP_ASSET_DIR,
    revision: process.env.ELDSTAD_REVISION || null,
    version: releaseVersion(process.env.ELDSTAD_VERSION),
    aiProviders: demo ? undefined : readAiProviders(process.env),
    secure: base.protocol === "https:", demo, host, port, setupToken: ELDSTAD_SETUP_TOKEN,
    uploadQuota: readPositiveInteger("ELDSTAD_UPLOAD_QUOTA_BYTES"),
    maxLiveStreams: readPositiveInteger("ELDSTAD_MAX_LIVE_STREAMS"),
    federationPeers: parseFederationPeers(process.env.ELDSTAD_FEDERATION_PEERS, isLoopback(base.hostname)),
    federationTrust: readFederationTrust(process.env.ELDSTAD_FEDERATION_TRUST, base.origin),
    passwordResetMail: demo ? undefined : readPasswordResetMailConfig(process.env, base),
    invitationEmailTransport,
    google: demo ? undefined : readGoogleConfig(process.env),
    signupChallenge: demo ? undefined : readSignupChallenge(process.env, hostname),
    passkeys: !demo && (hostname === "localhost" || (base.protocol === "https:" && isIP(hostname) === 0)) ? hostname : undefined,
    push: readPushConfig(process.env),
    nativePush: readApplePushConfig(process.env),
    pushRelayUrl: demo ? undefined : readWorkspacePushRelayUrl(process.env),
  };
}

type Config = ReturnType<typeof getConfig>;

function makeAuth(pool: Pool, config: Config, allowSignUp = false, store?: ChatStore,
  google?: BetterAuthOptions) {
  return betterAuth({
    ...google,
    appName: "Eldstad",
    baseURL: config.origin,
    secret: config.secret,
    database: pool,
    plugins: [
      ...(config.passkeys ? [passkey({ rpID: config.passkeys, rpName: "Eldstad", origin: config.origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      })] : []),
      ...(store ? [passwordTwoFactor(store), providerJoinPlugin(store, config), companyOidcPlugin(store, {
        ...config, google: Boolean(config.google), passkey: Boolean(config.passkeys),
      })] : []),
    ],
    ...(store && {
      verification: { additionalFields: { passwordProof: passwordProofField } },
      session: { additionalFields: { oidcProviderId: { type: "string", required: false, input: false } } },
    }),
    emailAndPassword: {
      enabled: true, disableSignUp: !allowSignUp, autoSignIn: !allowSignUp,
      password: {
        hash: hashPassword,
        async verify(input) {
          const valid = await verifyPassword(input);
          const attempt = passwordAttempt.getStore();
          if (valid && attempt?.kind === "password") attempt.verifiedHash = input.hash;
          return valid;
        },
      },
    },
    advanced: { cookiePrefix: "eldstad", useSecureCookies: config.secure },
    rateLimit: { enabled: true },
    databaseHooks: {
      ...google?.databaseHooks,
      ...(store && {
        session: { create: {
          before: async (session) => {
            const oidcId = typeof session.oidcProviderId === "string" ? session.oidcProviderId : undefined;
            return await store.isBrowserSessionAllowed(session.userId, oidcId, oidcId ? "companySso" : browserSignInMethod.getStore())
              ? undefined : false;
          },
        } },
        verification: { create: { before: bindPasswordProof } },
      }),
    },
  });
}

const threadId = { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] };
const sendSchema = {
  body: {
    type: "object", additionalProperties: false, required: ["idempotencyKey", "threadId", "body"],
    properties: {
      idempotencyKey: { type: "string", format: "uuid" }, threadId, body: { type: "string", maxLength: 8000 },
      title: { type: "string", maxLength: forumPostTitleMaxLength },
      tagIds: forumTagIdsSchema,
      attachmentIds: {
        type: "array", maxItems: attachmentMaxPerMessage, uniqueItems: true, items: { type: "string", format: "uuid" },
      },
      references: messageReferenceSchema,
    },
  },
};
const readSchema = {
  body: {
    type: "object", additionalProperties: false, required: ["threadId", "through"],
    properties: { threadId, through: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } },
  },
};
const createWebhookSchema = {
  body: {
    type: "object", additionalProperties: false, required: ["name"],
    properties: { name: { type: "string", minLength: 1, maxLength: 80 } },
  },
};
const webhookIdSchema = {
  params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
};

type ChannelQuery = { channelId?: string };
const channelQuerySchema = { type: "object", properties: { channelId: { type: "string", format: "uuid" } } };
const maxDeltaBytes = 128 * 1024;

function selectedChannel({ query }: { query: ChannelQuery }) {
  return query.channelId?.toLowerCase();
}

function parseCursor(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new RequestError(400, "Use a valid event cursor.");
  }
  return Number(value);
}

type HistoryQuery = { channelId: string; before?: string; after?: string };
const historyCursorSchema = { type: "string", pattern: "^\\d{1,16}$" };
const historyRangeProperties = { ...channelQuerySchema.properties, before: historyCursorSchema, after: historyCursorSchema };

function historyBounds({ before, after }: HistoryQuery) {
  if (before !== undefined && after !== undefined) throw new RequestError(400, "Choose one history direction.");
  return { before: before === undefined ? undefined : parseCursor(before), after: after === undefined ? undefined : parseCursor(after) };
}

async function serve(config: Config): Promise<void> {
  const attachmentStorage = createAttachmentStorage(process.env);
  const { pool, store, database } = connect(config.connection, config.uploadQuota, Boolean(config.push),
    Boolean(config.nativePush || config.pushRelayUrl));
  const pushRelay = config.demo ? undefined : new WorkspacePushRelay(database, config.pushRelayUrl, config.origin, config.secret, startPushWorker);
  const checkForUpdates = createReleaseUpdateCheck(config.version);
  const app = Fastify({
    // Bearer webhook URLs must never be serialized into request logs, even for unmatched routes.
    logger: { serializers: { req: (request: { method: string }) => ({ method: request.method }) } },
    bodyLimit: 48 * 1024,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const auth = makeAuth(pool, config, false, config.demo ? undefined : store,
    config.google && googleAuthOptions(config.google, store));
  const agentOAuth = createAgentOAuthProvider({ pool, origin: config.origin, secret: config.secret,
    activeGrant: (grantId, ownerId, clientId) => store.activeAgentOAuthGrant(grantId, ownerId, clientId) });
  const passwordResetMailer = config.passwordResetMail && createPasswordResetMailer(store, config.passwordResetMail,
    () => app.log.warn("Could not send password reset email."));
  const signupMailer = config.passwordResetMail && createWorkspaceSignupMailer(store, config.passwordResetMail,
    () => app.log.warn("Could not send workspace verification email."));
  const guestMailer = config.passwordResetMail && createGuestSignupMailer(store, config.passwordResetMail,
    () => app.log.warn("Could not send guest verification email."));
  const invitationMailer = config.invitationEmailTransport === "auto" && config.passwordResetMail
    ? createWorkspaceInvitationMailer(config.passwordResetMail, () => app.log.warn("Could not send workspace invitation email.")) : undefined;
  const streams = createChannelEventStreams({ instanceLimit: config.maxLiveStreams });
  const emitTyping = createChatTyping(streams.publishTyping);
  const agentEvents = createAgentEvents(store);
  const limitChatRead = createChatReadLimiter();
  const channelDelta = createChannelDeltaBatches((channelId, readers) => store.channelDeltas(channelId, readers, config.demo));
  const workspaceEvents = createWorkspaceEventUpdates(store, streams.workspaceMemberIds, streams.publishWorkspace,
    (error) => app.log.warn(error, "Could not project workspace live updates"));
  const eventListener = createChannelEventListener(config.connection, streams.wake,
    (scope) => scope ? workspaceEvents.wake(scope) : workspaceEvents.reconcile(),
    () => app.log.warn("PostgreSQL live chat listener unavailable. Retrying."), agentEvents.wake);
  const pushShutdown = new AbortController();
  const agentShutdown = new AbortController();
  const personalAgents = new PersonalAgentStore(pool);
  const fallbackPersonalProvider = readPersonalAgentProvider(config.aiProviders, process.env);
  const hasPersonalAgentCredentials = Object.values(config.aiProviders ?? {}).some(({ configured }) => configured);
  const readPersonalProvider = async () => {
    if (!config.aiProviders || !hasPersonalAgentCredentials || await store.workspaceInCommunityMode()) return;
    const selected = await store.personalAgentModel();
    if (!selected) return fallbackPersonalProvider;
    const { baseUrl, apiKey } = config.aiProviders[selected.kind];
    if (apiKey) return { ...selected, baseUrl, apiKey };
  };
  let pushWorker: Promise<void> | undefined;
  function startPushWorker() {
    if (pushWorker || pushShutdown.signal.aborted) return;
    pushWorker = runPushWorker(store, config.push, config.nativePush, config.origin, pushShutdown.signal,
      () => app.log.warn("Could not process pending push notifications"), pushRelay);
  }
  let agentWorker: Promise<void> | undefined;
  let scheduledChannelAgentWorker: Promise<void> | undefined;
  let personalAgentWorker: Promise<void> | undefined;
  pool.on("error", (error) => app.log.error(error, "Idle PostgreSQL connection failed"));

  app.addHook("preClose", async () => {
    streams.close();
    agentEvents.close();
    workspaceEvents.close();
    pushShutdown.abort();
    agentShutdown.abort();
    await Promise.all([eventListener.close(), pushWorker, agentWorker, scheduledChannelAgentWorker, personalAgentWorker,
      passwordResetMailer?.close(), signupMailer?.close(), guestMailer?.close()]);
  });
  app.addHook("onClose", () => store.close());
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0];
    if (path === agentOAuthLoginPath || path === `${agentOAuthLoginPath}/`) {
      reply.header("Cache-Control", "no-store");
      reply.header("Content-Security-Policy", "frame-ancestors 'none'");
      reply.header("Referrer-Policy", "no-referrer");
    }
    if (/^\/(?:reset-password|guest-join|join|signup)\/?(?:\?|$)/.test(request.url)) {
      reply.header("Referrer-Policy", "no-referrer");
    }
    if (!request.url.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    const origin = request.headers.origin;
    const mcpOAuthCallback = request.method === "GET" &&
      ((config.aiProviders && request.routeOptions.url === mcpOAuthCallbackPath) ||
       (hasPersonalAgentCredentials && request.routeOptions.url === personalMcpOAuthCallbackPath));
    // OAuth providers return the browser by top-level navigation. Each callback validates its own state.
    if (((config.google && isGoogleCallback(request)) || (!config.demo && isCompanyOidcCallback(request)) || mcpOAuthCallback
      || (request.method === "GET" && request.routeOptions.url === agentOAuthAuthorizePath)) && origin === undefined
        && (request.headers["sec-fetch-mode"] === "navigate" || request.headers["sec-fetch-site"] !== "cross-site")) return;
    if ((origin !== undefined && origin !== config.origin) || request.headers["sec-fetch-site"] === "cross-site") {
      throw new RequestError(403, "This request must come from the Eldstad application.");
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ManagedFederationError) return reply.code(error.status).send({ message: error.message, code: error.code });
    if (error instanceof RequestError) return reply.code(error.statusCode).send({ message: error.message });
    if (typeof error === "object" && error !== null && "statusCode" in error
        && typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: error instanceof Error ? error.message : "The request is invalid." });
    }
    request.log.error(error);
    return reply.code(500).send({ message: "Something went wrong." });
  });

  function signedSession(request: FastifyRequest) {
    return auth.api.getSession({ headers: fromNodeHeaders(request.headers), query: { disableRefresh: true } });
  }

  async function currentSession(request: FastifyRequest) {
    const result = await signedSession(request);
    const oidcId = result && "oidcProviderId" in result.session ? result.session.oidcProviderId : undefined;
    return result && (config.demo || await store.isBrowserSessionAllowed(result.user.id, typeof oidcId === "string" ? oidcId : undefined)) ? result : null;
  }

  async function currentUser(request: FastifyRequest): Promise<ChatUser | null> {
    const session = await currentSession(request);
    if (!session) return null;
    return await store.profile(session.user.id) ?? await store.guestProfile(session.user.id);
  }

  async function requireUser(request: FastifyRequest): Promise<ChatUser> {
    const user = await currentUser(request);
    if (!user) throw new RequestError(401, "Sign in to continue.");
    if (user.guest) throw new RequestError(403, "This action requires workspace membership.");
    return user;
  }

  async function requireGuest(request: FastifyRequest): Promise<ChatUser> {
    const user = await currentUser(request);
    if (!user) throw new RequestError(401, "Sign in to continue.");
    if (!user.guest) throw new RequestError(403, "This action requires guest access.");
    return user;
  }

  async function requireBrowserSession(request: FastifyRequest) {
    const result = await currentSession(request);
    if (!result || !await store.hasActiveWorkspaceMembership(result.user.id)) throw new RequestError(401, "Sign in to continue.");
    return result.session;
  }

  async function authHandler(request: FastifyRequest, reply: FastifyReply, authPath = request.url) {
    const route = request.routeOptions.url;
    const attempt: PasswordAttempt | undefined = !config.demo && route === "/api/auth/sign-in/email" ? { kind: "password" }
      : route === verifyTotpPath || route === verifyRecoveryCodePath ? { kind: "second-factor" } : undefined;
    const signInMethod = attempt ? "password" : route === "/api/auth/passkey/verify-authentication"
      || route === "/api/auth/passkey/generate-authenticate-options" ? "passkey" : undefined;
    if (signInMethod && !await store.allowsSignInMethod(signInMethod)) {
      throw new RequestError(403, "This sign-in method is disabled for the workspace.");
    }
    const headers = fromNodeHeaders(request.headers);
    headers.delete("content-length");
    const authRequest = new Request(new URL(authPath, config.origin), {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
    });
    const run = () => attempt ? passwordAttempt.run(attempt, () => auth.handler(authRequest)) : auth.handler(authRequest);
    const response = await (signInMethod ? browserSignInMethod.run(signInMethod, run) : run());
    if (attempt && response.ok) {
      const result = await response.clone().json() as { token?: string; user?: { id: string }; twoFactorRedirect?: boolean };
      if (attempt.kind === "password") {
        const accepted = attempt.verifiedHash && (result.twoFactorRedirect === true || (result.user && result.token
          && await store.confirmPasswordSession(result.user.id, result.token, attempt.verifiedHash)));
        if (!accepted) throw new RequestError(401, "Invalid email or password.");
      } else {
        const challenge = attempt.challenge;
        if (!challenge || result.user?.id !== challenge.userId || !result.token
            || !await store.confirmPasswordSession(challenge.userId, result.token, challenge.passwordProof, true)) {
          return reply.code(401).send({ code: "INVALID_TWO_FACTOR_COOKIE", message: "This sign-in attempt expired. Enter your password again." });
        }
      }
    }
    if (route === "/api/auth/passkey/verify-authentication" && response.ok) {
      const { session } = await response.clone().json() as { session: { id: string; userId: string } };
      const { response: credential } = request.body as { response: { id: string } };
      if (!await store.confirmPasskeySession(session.userId, session.id, credential.id)) {
        throw new RequestError(401, "This passkey is unavailable. Try another way to sign in.");
      }
    }
    for (const [name, value] of response.headers) {
      if (name !== "set-cookie") reply.header(name, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) reply.header("Set-Cookie", cookies);
    if (route === confirmTwoFactorSetupPath && response.ok) return reply.send({ status: true });
    return reply.code(response.status).send(await response.text());
  }

  app.post("/api/auth/sign-in/email", authHandler);
  app.post("/api/auth/sign-out", authHandler);
  if (!config.demo) {
    app.get("/api/auth/provider-join", authHandler);
    app.post("/api/auth/provider-join", authHandler);
  }
  registerBrowserSecurity(app, store, requireBrowserSession, authHandler,
    { passkeys: Boolean(config.passkeys), google: Boolean(config.google) });
  registerPasswordTwoFactor(app, store, requireBrowserSession, async (request) => Boolean(await currentSession(request)), authHandler, !config.demo);
  registerGoogleAuth(app, auth, store, config.origin, config.google, pool, currentUser, config.signupChallenge);
  const signInCapabilities = { passkey: Boolean(config.passkeys), google: Boolean(config.google) };
  if (!config.demo) registerCompanyOidc(app, store, { ...config, ...signInCapabilities }, requireBrowserSession, authHandler);
  // Keep native workspace probes and background reads from extending idle sessions.
  app.post("/api/session/refresh", async (request, reply) => {
    await requireBrowserSession(request);
    const { response, headers } = await auth.api.getSession({
      headers: fromNodeHeaders(request.headers), returnHeaders: true,
    });
    if (!response) throw new RequestError(401, "Sign in to continue.");
    const cookies = headers.getSetCookie();
    if (cookies.length) reply.header("Set-Cookie", cookies);
    return reply.code(204).send();
  });
  app.get("/api/session", async (request) => {
    const user = await currentUser(request);
    const setupRequired = !config.demo && await store.needsWorkspaceSetup();
    const { passwordSignIn, passkeySignIn, googleSignIn, passwordSignup, companySso } = await store.publicSignInMethods(signInCapabilities);
    const emailSignup = Boolean(signupMailer) && passwordSignup;
    return {
      user, demo: config.demo, setupRequired, passwordSignIn, emailSignup, companySso,
      googleSignIn: googleSignIn && !setupRequired, passkeySignIn: passkeySignIn && !setupRequired,
      passwordResetByEmail: Boolean(passwordResetMailer) && passwordSignIn,
      openSignup: !user && Boolean(emailSignup || googleSignIn || companySso) && await store.hasOpenWorkspaceSignup(),
      ...(!user && config.signupChallenge && { signupChallengeSiteKey: config.signupChallenge.siteKey }),
    };
  });
  app.get("/healthz", async (_request, reply) => {
    try {
      await store.ready();
      return { ready: true };
    } catch {
      return reply.code(503).send({ ready: false });
    }
  });
  app.get("/version", async (_request, reply) => {
    return reply.header("Cache-Control", "no-store").send({ revision: config.revision, ...(config.version && { version: config.version }) });
  });
  app.get("/api/updates", async (request, reply) => {
    await requireUser(request);
    return reply.header("Cache-Control", "no-store").send(await checkForUpdates());
  });

  app.get<{ Querystring: ChannelQuery }>("/api/chat", { schema: { querystring: channelQuerySchema } }, async (request) => ({
    ...await store.snapshot(await requireUser(request), selectedChannel(request)), publicOrigin: config.origin,
  }));
  app.get<{ Querystring: HistoryQuery & { targetKind?: ChannelLinkKind; targetId?: string } }>("/api/chat/history", {
    schema: { querystring: { type: "object", required: ["channelId"], additionalProperties: false, properties: {
      ...historyRangeProperties, targetKind: { type: "string", enum: ["messages", "threads", "handoffs"] },
      targetId: { type: "string", format: "uuid" },
    } } },
  }, (request, reply) => limitChatRead(reply.raw, async () => {
    const user = await requireUser(request);
    const { targetKind, targetId, channelId } = request.query;
    const bounds = historyBounds(request.query);
    if (Boolean(targetKind) !== Boolean(targetId) || (targetId && (bounds.before !== undefined || bounds.after !== undefined))) {
      throw new RequestError(400, "Choose a history link or a page cursor.");
    }
    const target = targetKind && targetId ? { kind: targetKind, id: targetId.toLowerCase() } : undefined;
    return { ...await store.chatHistory(user, channelId.toLowerCase(), bounds, target), publicOrigin: config.origin };
  }, "interactive"));
  app.get<{ Querystring: HistoryQuery & { threadId: string } }>("/api/chat/thread", {
    schema: { querystring: { type: "object", required: ["channelId", "threadId"], additionalProperties: false, properties: {
      ...historyRangeProperties, threadId: { type: "string", format: "uuid" },
    } } },
  }, async (request) => store.chatThreadHistory(await requireUser(request), request.query.channelId.toLowerCase(),
    request.query.threadId.toLowerCase(), historyBounds(request.query)));
  app.get<{ Querystring: HistoryQuery & { after: string } }>("/api/chat/changes", {
    schema: { querystring: { type: "object", required: ["channelId", "after"], additionalProperties: false, properties: {
      ...channelQuerySchema.properties, after: historyCursorSchema,
    } } },
  }, async (request) => {
    const changes = await store.chatChanges(await requireUser(request), request.query.channelId.toLowerCase(), parseCursor(request.query.after));
    return changes.reset ? changes : { ...changes, publicOrigin: config.origin };
  });
  app.get<{ Querystring: { channelId: string } }>("/api/chat/pins", {
    schema: { querystring: { ...channelQuerySchema, required: ["channelId"], additionalProperties: false } },
  }, async (request) => ({ messages: await store.chatPins(await requireUser(request), request.query.channelId.toLowerCase()) }));
  app.post<{ Body: SendMessageInput; Querystring: ChannelQuery }>("/api/chat/messages", {
    schema: { ...sendSchema, querystring: channelQuerySchema },
  }, async (request) => {
    const user = await requireUser(request);
    const body = request.body.body.trim();
    const attachmentIds = request.body.attachmentIds?.map((id) => id.toLowerCase()) ?? [];
    if ((!body && !attachmentIds.length) || body.includes("\u0000") || new Set(attachmentIds).size !== attachmentIds.length) {
      throw new RequestError(400, "Enter a valid message or add attachments.");
    }
    const message = await store.post(user, {
      body, idempotencyKey: request.body.idempotencyKey.toLowerCase(), threadId: request.body.threadId?.toLowerCase() ?? null, attachmentIds,
      references: request.body.references, title: request.body.title, tagIds: request.body.tagIds,
    }, selectedChannel(request));
    return { message };
  });
  app.post<{ Body: MarkReadInput; Querystring: ChannelQuery }>("/api/chat/read", {
    schema: { ...readSchema, querystring: channelQuerySchema },
  }, async (request) => ({
    through: await store.markRead(await requireUser(request), request.body, selectedChannel(request)),
  }));

  app.get<{ Querystring: ChannelQuery }>("/api/chat/webhooks", { schema: { querystring: channelQuerySchema } }, async (request) => ({
    webhooks: await store.listWebhooks((await requireUser(request)).id, selectedChannel(request)),
  }));
  app.post<{ Body: { name: string }; Querystring: ChannelQuery }>("/api/chat/webhooks", {
    schema: { ...createWebhookSchema, querystring: channelQuerySchema },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const name = request.body.name.trim();
    if (!name || /[\p{Cc}]/u.test(name)) throw new RequestError(400, "Enter a valid sender name.");
    const issued = await store.createWebhook(user.id, name, selectedChannel(request));
    return reply.code(201).send(webhookUrl(config.origin, issued));
  });
  app.post<{ Params: { id: string }; Querystring: ChannelQuery }>("/api/chat/webhooks/:id/rotate", {
    schema: { ...webhookIdSchema, querystring: channelQuerySchema },
  }, async (request) => {
    const user = await requireUser(request);
    return webhookUrl(config.origin, await store.rotateWebhook(user.id, request.params.id, selectedChannel(request)));
  });
  app.delete<{ Params: { id: string }; Querystring: ChannelQuery }>("/api/chat/webhooks/:id", {
    schema: { ...webhookIdSchema, querystring: channelQuerySchema },
  }, async (request, reply) => {
    const user = await requireUser(request);
    await store.deleteWebhook(user.id, request.params.id, selectedChannel(request));
    return reply.code(204).send();
  });
  registerIncomingWebhooks(app, store);
  registerDecisions(app, store, requireUser);
  registerActivityRoutes(app, store, requireUser, personalAgents, limitChatRead);
  registerAgentOAuthRoutes(app, pool, store, agentOAuth, config.origin, requireUser);
  registerAgentRoutes(app, store, config.origin, requireUser, agentEvents, agentOAuth, emitTyping);
  if (config.aiProviders) {
    const fallback = fallbackPersonalProvider && { kind: fallbackPersonalProvider.kind, model: fallbackPersonalProvider.model };
    registerBuiltInAgentRoutes(app, store, config.secret, config.origin, config.aiProviders, requireUser, fallback);
  }
  const startAttachmentCleanup = registerAttachmentRoutes(app, store, attachmentStorage, requireUser);
  registerChannelRoutes(app, store, requireUser, limitChatRead);
  registerChannelSupportWorkflowRoutes(app, store, requireUser, limitChatRead);
  registerChannelAgentWorkflowRoutes(app, store, requireUser, limitChatRead);
  registerComposerDrafts(app, store, requireUser);
  registerChatTyping(app, store, requireUser, emitTyping);
  registerMessageActions(app, store, requireUser);
  registerLinkPreviews(app, store, config.origin, requireUser);
  registerProfileRoutes(app, store, requireUser, currentUser);
  registerPushRoutes(app, store, config.push, requireUser);
  registerNativePushRoutes(app, store, Boolean(config.nativePush), requireBrowserSession, pushRelay);
  registerSearchRoutes(app, store, requireUser);
  registerWorkspaceRoutes(app, store, config, requireUser, signInCapabilities,
    passwordResetMailer?.enqueue, signupMailer?.enqueue, invitationMailer, pushRelay);
  if (!config.demo) {
    registerModerationRoutes(app, store, requireUser);
    registerGuestInviteRoutes(app, store, config.origin, requireUser, signInCapabilities, guestMailer?.enqueue);
    registerGuestChatRoutes(app, store, attachmentStorage, requireGuest);
  }
  const transport = new ManagedFederationTransport(pool, config.federationTrust);
  const managedFederation = registerManagedFederation(app, pool, transport, config.secret, requireUser);
  registerFederationHome(app, store, config.origin, requireUser, transport);
  const federation = registerFederationPeer(app, pool, {
    peers: config.federationPeers, secret: config.secret, managed: transport,
    onAccessEnded: (relationshipId, grantId, code) => managedFederation.onAccessEnded(relationshipId, grantId, code),
  }, requireUser);
  const readPersonalContext = personalAgentContext(store, federation.personalAgentContext);
  registerPersonalAgentRoutes(app, personalAgents, readPersonalProvider, readPersonalContext, requireUser, store);
  if (hasPersonalAgentCredentials) {
    registerPersonalAgentConnectorRoutes(app, personalAgents, config.secret, config.origin, async (request) => {
      const user = await requireUser(request);
      await requirePersonalAgentProvider(readPersonalProvider);
      return user;
    });
  }

  type LiveRequest = { Querystring: ChannelQuery & { after?: unknown; deltas?: string } };

  async function chatEvents(request: FastifyRequest<LiveRequest>, reply: FastifyReply) {
    const workspaceLive = request.routeOptions.url === "/api/chat/live";
    const channelId = selectedChannel(request);
    const deltaChannel = workspaceLive || request.query.deltas === "1" ? channelId : undefined;
    const needsSession = workspaceLive || Boolean(deltaChannel);
    const session = needsSession ? await signedSession(request) : undefined;
    if (needsSession && !session) throw new RequestError(401, "Sign in to continue.");
    const memberId = session?.user.id ?? (await requireUser(request)).id;
    let after = parseCursor(request.headers["last-event-id"] ?? request.query.after);
    let scanned = after;
    if (reply.raw.destroyed) return;
    const stream = streams.reserve(memberId, channelId, workspaceLive || Boolean(deltaChannel), workspaceLive);
    const { controller, release, waitForChange } = stream;
    const onClose = () => controller.abort();
    reply.raw.once("close", onClose);
    try {
      let workspaceAccess = stream.accessRevision;
      async function workspaceUser() {
        while (!controller.signal.aborted) {
          workspaceAccess = stream.accessRevision;
          const user = await currentUser(request);
          if (user?.id !== memberId || controller.signal.aborted) return null;
          if (workspaceAccess === stream.accessRevision) return user;
        }
        return null;
      }
      // Subscribe before reading the cursor so a concurrent commit can wake this stream.
      const readDelta = deltaChannel && session ? async () => {
        const revision = stream.accessRevision;
        const result = await channelDelta(deltaChannel, { sessionId: session.session.id, after, scanned });
        return { result, revision };
      } : undefined;
      let initialDelta = await readDelta?.();
      while (initialDelta && initialDelta.revision !== stream.accessRevision && !controller.signal.aborted) {
        initialDelta = await readDelta?.();
      }
      if (initialDelta?.result.kind === "denied") {
        await requireUser(request);
        throw unavailable();
      }
      if (initialDelta) workspaceAccess = initialDelta.revision;
      if (workspaceLive && !readDelta) {
        const user = await workspaceUser();
        if (!user) throw new RequestError(401, "Sign in to continue.");
        if (user.guest) throw new RequestError(403, "This action requires workspace membership.");
      }
      const initial = !readDelta && !workspaceLive ? await store.eventCursor(memberId, after, channelId) : undefined;
      if (initial && (await currentUser(request))?.id !== memberId) throw new RequestError(401, "Sign in to continue.");
      if (reply.raw.destroyed) return;
      if (controller.signal.aborted) throw new RequestError(503, "Live chat is shutting down.");

      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      });
      const write = async (frame: string) => {
        if (!reply.raw.write(frame)) {
          await once(reply.raw, "drain", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
        }
      };
      const writeHint = (cursor: number) => write(`id: ${cursor}\nevent: change\ndata: ${JSON.stringify({ cursor })}\n\n`);
      const writeChange = async ({ scanned, change }: NonNullable<typeof initial>) => {
        after = scanned;
        if (change !== null) await writeHint(change);
      };
      const writeDelta = async ({ result, revision }: { result: ChannelDeltaResult; revision: number }) => {
        if (controller.signal.aborted || revision !== stream.accessRevision) return;
        if (result.kind === "idle") {
          scanned = result.scanned;
        } else if (result.kind === "change") {
          scanned = after = result.cursor;
          await writeHint(after);
        } else if (result.kind === "delta") {
          scanned = after = result.delta.cursor;
          const data = JSON.stringify(result.delta);
          if (Buffer.byteLength(data) > maxDeltaBytes) await writeHint(after);
          else await write(`id: ${after}\nevent: delta\ndata: ${data}\n\n`);
        }
      };
      await write(": connected\n\n");
      if (workspaceLive) await write("event: workspace-ready\ndata: {}\n\n");
      if (initialDelta) {
        await write(`event: ready\ndata: ${workspaceLive ? '{"typing":true}' : '{}'}\n\n`);
        await writeDelta(initialDelta);
      } else if (initial) await writeChange(initial);
      let heartbeat = Date.now() + 15_000;
      while (!controller.signal.aborted) {
        const changed = await waitForChange(Math.max(0, heartbeat - Date.now()));
        if (controller.signal.aborted) break;
        const heartbeatDue = Date.now() >= heartbeat;
        const channelChanged = stream.takeChannelChange();
        if (readDelta) {
          // Heartbeats also catch up across listener outages and expire idle sessions.
          if (channelChanged || heartbeatDue || workspaceAccess !== stream.accessRevision) {
            const next = await readDelta();
            if (next.result.kind === "denied" || controller.signal.aborted) break;
            workspaceAccess = next.revision;
            await writeDelta(next);
          }
        } else if (!workspaceLive) {
          // Requests without a channel still follow the current default.
          const result = changed || !eventListener.listening || !channelId ? await store.eventCursor(memberId, after, channelId) : undefined;
          if ((await currentUser(request))?.id !== memberId || controller.signal.aborted) break;
          if (result) await writeChange(result);
        }
        if (workspaceLive) {
          if (!readDelta && (heartbeatDue || workspaceAccess !== stream.accessRevision)) {
            const user = await workspaceUser();
            if (!user || user.guest) break;
          }
          if (workspaceAccess !== stream.accessRevision) continue;
          const update = stream.takeWorkspaceUpdate();
          if (update) {
            const data = JSON.stringify(update);
            // Only channel events advance Last-Event-ID.
            await write(`event: workspace\ndata: ${Buffer.byteLength(data) <= maxDeltaBytes ? data : '{"directory":"full","activity":true}'}\n\n`);
          }
          const typing = stream.takeTypingFrames();
          // Typing can expire or be dropped while durable changes are delivered.
          if (typing && eventListener.listening && workspaceAccess === stream.accessRevision
            && !controller.signal.aborted && !reply.raw.writableLength) {
            reply.raw.write(typing);
          }
        }
        if (Date.now() >= heartbeat) {
          await write(": keep-alive\n\n");
          heartbeat = Date.now() + 15_000;
        }
      }
    } catch (error) {
      if (!reply.sent) throw error;
      if (!controller.signal.aborted && !(error instanceof RequestError)) request.log.error(error, "Event stream closed unexpectedly");
    } finally {
      reply.raw.off("close", onClose);
      release();
      if (reply.sent && !reply.raw.destroyed) reply.raw.end();
    }
  }

  app.get<LiveRequest>("/api/chat/events", { schema: { querystring: channelQuerySchema } }, chatEvents);
  app.get<LiveRequest>("/api/chat/live", { schema: { querystring: channelQuerySchema } }, chatEvents);

  if (config.assets) {
    app.register(fastifyStatic, { root: resolve(config.assets), maxAge: 0 });
  }
  app.setNotFoundHandler(async (request, reply) => {
    if (config.assets && request.method === "GET" && !request.url.startsWith("/api/") && request.headers.accept?.includes("text/html")) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ message: "Not found." });
  });

  try {
    await migrate(pool);
    if (config.demo) {
      const bootstrapAuth = makeAuth(pool, config, true);
      await store.prepareDemo(async (email, name) => {
        const result = await bootstrapAuth.api.signUpEmail({ body: { email, name, password: demoPassword } });
        return result.user;
      });
    } else {
      await store.checkNonDemo();
    }
    eventListener.start();
    await app.listen({ host: config.host, port: config.port });
    startAttachmentCleanup();
    if (config.aiProviders) {
      agentWorker = runBuiltInAgentWorker(store, config.secret, config.origin, config.aiProviders, agentShutdown.signal,
        () => app.log.warn("Could not process a built-in agent run."), emitTyping);
      scheduledChannelAgentWorker = runScheduledChannelAgentWorker(store, config.secret, config.origin, config.aiProviders, agentShutdown.signal,
        () => app.log.warn("Could not process a scheduled channel agent run."));
    }
    if (hasPersonalAgentCredentials) {
      personalAgentWorker = runPersonalAgentWorker(personalAgents, store, config.secret, config.origin, readPersonalProvider, readPersonalContext,
        agentShutdown.signal, () => app.log.warn("Could not process a personal agent run."));
    }
    // A new workspace can offer Dash setup without polling the push queue before Connect.
    if (config.push || config.nativePush || await pushRelay?.hasEnrollment()) startPushWorker();
  } catch (error) {
    await app.close();
    throw error;
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      app.close().catch((error: unknown) => {
        app.log.error(error, "Could not close Eldstad cleanly");
        process.exitCode = 1;
      });
    });
  }
}

try {
  await serve(getConfig());
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
