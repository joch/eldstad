import { createHash, randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { maxBuiltInAgentConnectors, type ChatUser } from "@eldstad/protocol";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { describeAiProviders, listAiProviderModels, type AiProviderRegistry } from "./ai-providers.js";
import {
  BuiltInAgentRuntimeError, parseBuiltInAgentUrl, runBuiltInAgent, testBuiltInAgentProvider,
} from "./built-in-agent-runtime.js";
import { connectorToolName, discoverBuiltInAgentConnector } from "./built-in-agent-tools.js";
import {
  completeMcpOAuth, McpOAuthReconnectError, mcpOAuthCallbackPath, mcpOAuthClientMetadata, mcpOAuthMetadataPath, startMcpOAuth,
} from "./built-in-agent-oauth.js";
import { decryptMcpOAuth, encryptMcpOAuth, mcpOAuthCredentials } from "./built-in-agent-oauth-credentials.js";
import { RequestError, type BuiltInAgentJob, type ChatStore } from "./store.js";

const path = "/api/workspace/built-in-agent";
const providersPath = "/api/workspace/ai-providers";
const runPath = "/api/chat/channels/:channelId/threads/:threadId/agent-runs";
const uuid = z.uuid().transform((id) => id.toLowerCase());
const threadParams = z.object({ channelId: uuid, threadId: uuid });
const runParams = threadParams.extend({ runId: uuid });
const agentParams = z.object({ agentId: uuid });
const configBodyLimit = 128 * 1024;
const secretInput = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
const providerKind = z.enum(["openai", "opper"]);
const providerParams = z.object({ kind: providerKind });
const providerModel = z.string().trim().min(1).max(200);
const providerInput = z.strictObject({ kind: providerKind, model: providerModel });
const providerTestInput = z.strictObject({ model: providerModel });
const connectorUrl = z.string().trim().min(1).max(2048);
const connectorConnectionInput = z.strictObject({
  url: connectorUrl,
  token: secretInput.optional(),
  auth: z.enum(["none", "bearer", "oauth"]).optional(),
  oauthFlowId: uuid.optional(),
});
function validConnectorAuth({ token, auth, oauthFlowId }: z.infer<typeof connectorConnectionInput>) {
  return (!token || auth === "bearer" || auth === undefined) && (!oauthFlowId || auth === "oauth");
}
const connectorOwner = { channelId: uuid, agentId: uuid.optional() };
const connectorToolCatalogInput = connectorConnectionInput.extend(connectorOwner).refine(validConnectorAuth);
const oauthStartInput = z.strictObject({ ...connectorOwner, url: connectorUrl });
const oauthStatusParams = z.object({ flowId: uuid });
const oauthCallbackInput = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),
  iss: z.string().max(2048).optional(),
  error: z.string().max(256).optional(),
});
const configInput = z.strictObject({
  name: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/),
  instructions: z.string().trim().min(1).max(8_000),
  channelId: uuid,
  enabled: z.boolean(),
  provider: providerInput,
  web: z.boolean(),
  connectors: z.array(connectorConnectionInput.extend({
    tools: z.array(z.string().regex(connectorToolName)).min(1).max(12),
  }).refine(validConnectorAuth)).max(maxBuiltInAgentConnectors),
});

function parse<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new RequestError(400, message);
  return result.data;
}

function connectorEndpoint(input: string): string {
  try {
    const url = parseBuiltInAgentUrl(input);
    if (url.search || url.hash) throw new Error();
    return url.href;
  } catch {
    throw new RequestError(400, "Enter a public HTTPS URL without credentials, a query, or a fragment.");
  }
}

function oauthStateDigest(state: string) {
  return createHash("sha256").update(state).digest("hex");
}

export function registerBuiltInAgentRoutes(
  app: FastifyInstance, store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  const descriptions = describeAiProviders(providers);
  app.get(providersPath, async (request) => {
    await store.requireAiProviderAdmin((await requireUser(request)).id);
    return { providers: descriptions };
  });

  app.get(`${providersPath}/:kind/models`, async (request) => {
    await store.requireAiProviderAdmin((await requireUser(request)).id);
    const { kind } = parse(providerParams, request.params, "Choose an AI provider.");
    const { baseUrl, apiKey } = providers[kind];
    if (!apiKey) throw new RequestError(422, "Configure the provider’s API key on the server first.");
    try {
      return { models: await listAiProviderModels({ baseUrl, apiKey }, AbortSignal.timeout(12_000)) };
    } catch {
      throw new RequestError(502, "Could not load the provider’s models. You can enter a model ID manually.");
    }
  });

  app.post(`${providersPath}/:kind/test`, async (request) => {
    await store.requireAiProviderAdmin((await requireUser(request)).id);
    const { kind } = parse(providerParams, request.params, "Choose an AI provider.");
    const { model } = parse(providerTestInput, request.body, "Enter a model to test.");
    const provider = providers[kind];
    if (!provider.apiKey) throw new RequestError(422, "Configure the provider’s API key on the server first.");
    try {
      await testBuiltInAgentProvider({ kind, model, baseUrl: provider.baseUrl, apiKey: provider.apiKey }, AbortSignal.timeout(25_000));
    } catch (error) {
      throw new RequestError(422, error instanceof BuiltInAgentRuntimeError ? error.message
        : "The provider test failed. Check the URL, API key, model, and streamed tool-call support.");
    }
    return { ok: true };
  });

  app.get(path, async (request) => ({
    ...await store.getBuiltInAgentSettings((await requireUser(request)).id),
    providers: descriptions,
  }));

  app.get(mcpOAuthMetadataPath, async () => mcpOAuthClientMetadata(origin));

  app.post(`${path}/connector/oauth/start`, async (request) => {
    const { id: userId } = await requireUser(request);
    const input = parse(oauthStartInput, request.body, "Choose an agent channel and MCP server URL.");
    const url = connectorEndpoint(input.url);
    const authorize = () => store.requireBuiltInAgentConnectorAccess(userId, input.channelId, input.agentId);
    await authorize();
    const state = randomBytes(32).toString("base64url");
    let started;
    try {
      started = await startMcpOAuth(url, origin, state, { authorize, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(422, "Could not start OAuth with this MCP server. Check its URL and OAuth configuration.");
    }
    await authorize();
    const flowId = await store.createBuiltInAgentOAuthFlow({
      state_digest: oauthStateDigest(state), user_id: userId, channel_id: input.channelId, agent_id: input.agentId ?? null,
      url, secret: await encryptMcpOAuth(secret, started.data),
    });
    return { flowId, authorizationUrl: started.authorizationUrl };
  });

  app.get(`${path}/connector/oauth/:flowId`, async (request) => {
    const { id: userId } = await requireUser(request);
    const { flowId } = parse(oauthStatusParams, request.params, "Choose an OAuth connection.");
    return { status: await store.builtInAgentOAuthStatus(userId, flowId) };
  });

  app.get(mcpOAuthCallbackPath, async (request, reply) => {
    let flowId: string | undefined;
    let connected = false;
    try {
      const { id: userId } = await requireUser(request);
      const input = parse(oauthCallbackInput, request.query, "The OAuth response is invalid.");
      const flow = await store.claimBuiltInAgentOAuthFlow(userId, oauthStateDigest(input.state));
      flowId = flow.id;
      if (!input.code || input.error) throw new Error("Consent was not completed.");
      const authorize = () => store.requireBuiltInAgentConnectorAccess(userId, flow.channel_id, flow.agent_id ?? undefined);
      await authorize();
      const data = await completeMcpOAuth(flow.url, origin, await decryptMcpOAuth(secret, flow.secret),
        { code: input.code, iss: input.iss }, { authorize, signal: AbortSignal.timeout(15_000) });
      await authorize();
      connected = await store.finishBuiltInAgentOAuthFlow(flowId, await encryptMcpOAuth(secret, data));
    } catch {
      if (flowId) await store.finishBuiltInAgentOAuthFlow(flowId, null).catch(() => {});
    }
    const heading = connected ? "MCP server connected" : "Could not connect the MCP server";
    const detail = connected ? "Return to Eldstad to select the agent’s tools and save."
      : "Return to Eldstad and try connecting again from the same signed-in account.";
    return reply.code(connected ? 200 : 400).headers({
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }).type("text/html; charset=utf-8").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${heading}</title><h1>${heading}</h1><p>${detail}</p></html>`);
  });

  app.post(`${path}/connector/tools`, async (request) => {
    const user = await requireUser(request);
    const input = parse(connectorToolCatalogInput, request.body, "Check the channel, MCP server URL, and token.");
    const url = connectorEndpoint(input.url);
    const saved = await store.builtInAgentConnectorCredentials(user.id, input.channelId, url, input.agentId);
    const useOAuth = input.auth === "oauth" || (input.auth === undefined && !input.token && Boolean(saved?.oauth_state));
    try {
      const access = { authorize: () => store.requireBuiltInAgentConnectorAccess(user.id, input.channelId, input.agentId),
        signal: AbortSignal.timeout(12_000) };
      const oauth = useOAuth && (input.oauthFlowId
        ? mcpOAuthCredentials(store, secret, origin, { flowId: input.oauthFlowId, userId: user.id, channelId: input.channelId, agentId: input.agentId, url }, access)
        : input.agentId && saved?.oauth_state
          ? mcpOAuthCredentials(store, secret, origin, { agentId: input.agentId, url }, access) : undefined);
      if (useOAuth && !oauth) throw new McpOAuthReconnectError();
      const token = input.auth === "none" || useOAuth ? undefined
        : input.token ?? (saved?.token ? await symmetricDecrypt({ key: secret, data: saved.token }) : undefined);
      if (input.auth === "bearer" && !token) throw new RequestError(422, "Enter a bearer token for this MCP server.");
      const tools = await discoverBuiltInAgentConnector({ url, token, oauth: oauth || undefined }, access);
      return { tools };
    } catch (error) {
      if (error instanceof McpOAuthReconnectError) throw new RequestError(409, "Reconnect this MCP server to continue.");
      if (error instanceof RequestError) throw error;
      throw new RequestError(502, "Could not load tools from the MCP server. Check its URL and credentials.");
    }
  });

  async function saveAgent(request: FastifyRequest, agentId?: string) {
    const user = await requireUser(request);
    await store.requireAiProviderAdmin(user.id);
    const input = parse(configInput, request.body, "Check the agent name, instructions, provider, and channel.");
    if (input.enabled && !providers[input.provider.kind].configured) {
      throw new RequestError(422, "Configure the selected provider’s API key on the server before enabling the agent.");
    }
    const connections = input.connectors.map((connector) => ({ ...connector, url: connectorEndpoint(connector.url) }));
    if (new Set(connections.map(({ url }) => url)).size !== connections.length) {
      throw new RequestError(400, "Add each MCP server only once per agent.");
    }
    const connectors = await Promise.all(connections.map(async ({ url, tools, token, auth, oauthFlowId }) => ({
      url, tools: [...new Set(tools)], auth, oauthFlowId,
      ...(token && { token: await symmetricEncrypt({ key: secret, data: token }) }),
    })));
    return { agent: await store.setBuiltInAgent(user.id, { ...input, connectors }, agentId) };
  }

  app.post(path, { bodyLimit: configBodyLimit }, async (request, reply) => {
    const result = await saveAgent(request);
    return reply.code(201).send(result);
  });
  app.put(`${path}/:agentId`, { bodyLimit: configBodyLimit }, async (request) => {
    const { agentId } = parse(agentParams, request.params, "Choose an agent.");
    return saveAgent(request, agentId);
  });

  app.get(runPath, async (request) => {
    const user = await requireUser(request);
    const { channelId, threadId } = parse(threadParams, request.params, "Choose a channel thread.");
    return { runs: await store.listBuiltInAgentRuns(user.id, channelId, threadId) };
  });
  for (const action of ["cancel", "retry"] as const) {
    app.post(`${runPath}/:runId/${action}`, async (request) => {
      const user = await requireUser(request);
      const { channelId, threadId, runId } = parse(runParams, request.params, "Choose an agent run.");
      return { run: await store.changeBuiltInAgentRun(user.id, channelId, threadId, runId, action) };
    });
  }
}

async function monitorJob(store: ChatStore, job: BuiltInAgentJob, signal: AbortSignal, revoke: AbortController) {
  while (!signal.aborted) {
    await wait(1_000, undefined, { signal }).catch(() => {});
    if (signal.aborted) return;
    if (!await store.mayRunBuiltInAgent(job)) {
      revoke.abort();
      return;
    }
  }
}

async function handleJob(store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry, job: BuiltInAgentJob, shutdown: AbortSignal) {
  const startedAt = new Date();
  const timeout = AbortSignal.timeout(75_000);
  const stopMonitor = new AbortController();
  const revoke = new AbortController();
  const signal = AbortSignal.any([shutdown, timeout, revoke.signal]);
  const monitor = monitorJob(store, job, AbortSignal.any([signal, stopMonitor.signal]), revoke)
    .catch(() => revoke.abort());
  let output: { body: string } | { error: string; retryable: boolean };
  let steeringVersion: number | undefined;
  try {
    const work = await store.readBuiltInAgentJob(job);
    if (!work) {
      await store.finishBuiltInAgentRun(job, { error: "The agent or conversation is no longer available.", retryable: false });
      return;
    }
    const { agent, thread, precedingReplies, request, connectors } = work;
    steeringVersion = work.steeringVersion;
    const provider = providers[agent.provider_kind];
    if (!provider.apiKey) throw new BuiltInAgentRuntimeError("The agent’s model provider needs an API key on the server.", false);
    const authorize = async () => {
      signal.throwIfAborted();
      if (!await store.mayRunBuiltInAgent(job)) throw new Error("The agent run is no longer available.");
    };
    const body = await runBuiltInAgent({
      name: agent.name,
      instructions: agent.instructions,
      input: JSON.stringify({
        channel: { name: agent.channel_name, visibility: agent.visibility },
        threadUrl: new URL(`/threads/${encodeURIComponent(job.thread_id)}`, origin).href,
        thread,
        precedingReplies,
        request,
        currentTime: { timestamp: startedAt.toISOString(), timezone: "UTC" },
      }),
      // Generated Eldstad links and author names do not qualify as user-supplied public URLs.
      webContext: JSON.stringify([thread?.body, ...precedingReplies.map(({ body }) => body), request.body]),
      web: agent.web,
      signal,
      steering: async () => {
        const { version, requests } = await store.readBuiltInAgentSteering(job);
        steeringVersion = version;
        return requests;
      },
      authorize,
      provider: {
        kind: provider.kind, model: agent.provider_model, baseUrl: provider.baseUrl, apiKey: provider.apiKey,
      },
      connectors: await Promise.all(connectors.map(async ({ url, tools, token, oauth_state }) => ({
        url, tools, token: token ? await symmetricDecrypt({ key: secret, data: token }) : undefined,
        ...(oauth_state && { oauth: mcpOAuthCredentials(store, secret, origin, { agentId: agent.agent_id, url }, { signal, authorize }) }),
      }))),
    });
    output = { body: body.trim().slice(0, 16_000) };
    if (!output.body) output = { error: "The model returned an empty reply.", retryable: true };
  } catch (error) {
    output = error instanceof BuiltInAgentRuntimeError ? { error: error.message, retryable: error.retryable }
      : { error: timeout.aborted ? "The agent took too long to respond." : "The agent could not complete this request.", retryable: true };
  } finally {
    stopMonitor.abort();
    await monitor;
  }
  await store.finishBuiltInAgentRun(job, shutdown.aborted ? "requeue" : output, steeringVersion);
}

export async function runBuiltInAgentWorker(
  store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry, shutdown: AbortSignal, onError: () => void,
) {
  while (!shutdown.aborted) {
    try {
      const job = await store.claimBuiltInAgentRun();
      if (job) {
        await handleJob(store, secret, origin, providers, job, shutdown);
        continue;
      }
    } catch {
      onError();
    }
    await wait(750, undefined, { signal: shutdown }).catch(() => {});
  }
}
