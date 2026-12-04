import { createHash, randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { toUSVString } from "node:util";
import {
  builtInAgentListenEvents, builtInAgentRunLimitBounds, maxBuiltInAgentChannels, maxBuiltInAgentInstructionsLength,
  type BuiltInAgentProviderInput, type ChatUser, type PersonalAgentModelSettings, type ScheduledChannelAgentRun,
} from "@eldstad/protocol";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { monitorAgentRun } from "./agent-conversation.js";
import { connectorConfigInput, connectorConnectionInput, connectorEndpoint, connectorUrl,
  oauthCallbackInput, oauthStateDigest, oauthStatusParams, validConnectorAuth } from "./agent-connector-input.js";
import { describeAiProviders, listAiProviderModels, type AiProviderRegistry } from "./ai-providers.js";
import { approvalDecisionInput, approvalDraftRevisionInput, readAgentCheckpoint, sealAgentCheckpoint } from "./agent-approval-checkpoint.js";
import { reviseMcpApprovalDraft } from "./agent-approval-draft.js";
import { AgentRunTrace } from "./built-in-agent-run-trace.js";
import {
  BuiltInAgentRuntimeError, channelAgentEventActions, runBuiltInAgent, testBuiltInAgentProvider,
} from "./built-in-agent-runtime.js";
import { discoverBuiltInAgentConnector } from "./built-in-agent-tools.js";
import {
  completeMcpOAuth, McpOAuthReconnectError, mcpOAuthCallbackPath, mcpOAuthClientMetadata, mcpOAuthMetadataPath, startMcpOAuth,
} from "./built-in-agent-oauth.js";
import { decryptMcpOAuth, encryptMcpOAuth, mcpOAuthCredentials } from "./built-in-agent-oauth-credentials.js";
import { AgentToolApprovalRequired } from "./mcp-agent-approval.js";
import { channelAgentScheduleInput } from "./personal-agent-task-clock.js";
import type { createChatTyping } from "./chat-typing.js";
import type { ChannelAgentScheduleJob } from "./store-channel-agent-schedules.js";
import { RequestError, type BuiltInAgentJob, type BuiltInAgentOutput, type ChatStore } from "./store.js";

const path = "/api/workspace/built-in-agent";
const providersPath = "/api/workspace/ai-providers";
const runPath = "/api/chat/channels/:channelId/threads/:threadId/agent-runs";
const uuid = z.uuid().transform((id) => id.toLowerCase());
const threadParams = z.object({ channelId: uuid, threadId: uuid });
const runParams = threadParams.extend({ runId: uuid });
const agentParams = z.object({ agentId: uuid });
const scheduleHistoryParams = agentParams.extend({ channelId: uuid });
const scheduleTraceParams = scheduleHistoryParams.extend({ runId: uuid });
const scheduleTestInput = z.strictObject({ idempotencyKey: uuid });
const workerCleanupAllowance = 20_000;
// Every assigned channel can carry a schedule prompt, including escaped JSON characters.
const configBodyLimit = 2 * 1024 * 1024;
const providerKind = z.enum(["openai", "opper"]);
const providerParams = z.object({ kind: providerKind });
const providerModel = z.string().trim().min(1).max(200);
const providerInput = z.strictObject({ kind: providerKind, model: providerModel });
const personalAgentModelInput = z.strictObject({
  provider: providerInput.extend({ model: providerModel.regex(/^[^\x00-\x1f\x7f]+$/) }),
});
const providerTestInput = z.strictObject({ model: providerModel });
const connectorOwner = { channelId: uuid, agentId: uuid.optional() };
const connectorToolCatalogInput = connectorConnectionInput.extend(connectorOwner).refine(validConnectorAuth);
const oauthStartInput = z.strictObject({ ...connectorOwner, url: connectorUrl });
const listenSubscriptionInput = z.strictObject({
  channelId: uuid,
  events: z.array(z.enum(builtInAgentListenEvents)).min(1).max(builtInAgentListenEvents.length)
    .refine((events) => new Set(events).size === events.length),
});
const runLimitsInput = z.strictObject({
  maxTurns: z.number().int().min(builtInAgentRunLimitBounds.maxTurns.min).max(builtInAgentRunLimitBounds.maxTurns.max).nullable(),
  timeoutSeconds: z.number().int().min(builtInAgentRunLimitBounds.timeoutSeconds.min)
    .max(builtInAgentRunLimitBounds.timeoutSeconds.max).nullable(),
});
const configInput = z.strictObject({
  name: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/),
  instructions: z.string().trim().min(1).max(maxBuiltInAgentInstructionsLength),
  channelId: uuid.optional(),
  channelIds: z.array(uuid).min(1).max(maxBuiltInAgentChannels).optional(),
  listenSubscriptions: z.array(listenSubscriptionInput).max(maxBuiltInAgentChannels).optional(),
  schedules: z.array(channelAgentScheduleInput).max(maxBuiltInAgentChannels).optional(),
  enabled: z.boolean(),
  provider: providerInput,
  runLimits: runLimitsInput.optional(),
  web: z.boolean(),
  connectors: connectorConfigInput,
}).refine(({ channelId, channelIds }) => channelIds
  ? new Set(channelIds).size === channelIds.length && (channelId === undefined || channelId === channelIds[0])
  : channelId !== undefined)
  .transform((input) => ({ ...input, channelIds: input.channelIds ?? [input.channelId!] }))
  .refine(({ channelIds, listenSubscriptions = [], schedules = [] }) => {
    const listeningChannels = listenSubscriptions.map(({ channelId }) => channelId);
    const scheduledChannels = schedules.map(({ channelId }) => channelId);
    return new Set(listeningChannels).size === listeningChannels.length && listeningChannels.every((id) => channelIds.includes(id))
      && new Set(scheduledChannels).size === scheduledChannels.length && scheduledChannels.every((id) => channelIds.includes(id));
  });

function parse<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new RequestError(400, message);
  return result.data;
}

export function registerBuiltInAgentRoutes(
  app: FastifyInstance, store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  personalAgentDefault?: BuiltInAgentProviderInput,
) {
  const descriptions = describeAiProviders(providers);
  app.get(providersPath, async (request) => {
    await store.requireAiProviderAdmin((await requireUser(request)).id);
    return { providers: descriptions };
  });

  const personalAgentModelPath = `${providersPath}/personal-agent`;
  app.get(personalAgentModelPath, async (request): Promise<PersonalAgentModelSettings> => {
    await store.requirePersonalAgentModelOwner((await requireUser(request)).id);
    const provider = await store.personalAgentModel() ?? personalAgentDefault;
    return { provider: provider ? { kind: provider.kind, model: provider.model } : null };
  });
  app.put(personalAgentModelPath, async (request): Promise<PersonalAgentModelSettings> => {
    const { id } = await requireUser(request);
    await store.requirePersonalAgentModelOwner(id);
    const { provider } = parse(personalAgentModelInput, request.body, "Choose an AI provider and enter a valid model.");
    if (!providers[provider.kind].apiKey) throw new RequestError(422, "Configure the provider’s API key on the server first.");
    await store.setPersonalAgentModel(id, provider);
    return { provider };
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
    const detail = connected ? "Return to Eldstad to save your connection."
      : "Return to Eldstad and try connecting again from the same signed-in account.";
    return reply.code(connected ? 200 : 400).headers({
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }).type("text/html; charset=utf-8").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${heading}</title><h1>${heading}</h1><p>${detail}</p></html>`);
  });

  async function connectorCatalog(userId: string, input: z.infer<typeof connectorToolCatalogInput>) {
    const url = connectorEndpoint(input.url);
    const saved = await store.builtInAgentConnectorCredentials(userId, input.channelId, url, input.agentId);
    const useOAuth = input.auth === "oauth" || (input.auth === undefined && !input.token && Boolean(saved?.oauth_state));
    try {
      const access = { authorize: () => store.requireBuiltInAgentConnectorAccess(userId, input.channelId, input.agentId),
        signal: AbortSignal.timeout(12_000) };
      const oauth = useOAuth && (input.oauthFlowId
        ? mcpOAuthCredentials(store, secret, origin, { flowId: input.oauthFlowId, userId, channelId: input.channelId, agentId: input.agentId, url }, access)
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
  }

  app.post(`${path}/connector/tools`, async (request) => connectorCatalog((await requireUser(request)).id,
    parse(connectorToolCatalogInput, request.body, "Check the channel, MCP server URL, and token.")));

  async function saveAgent(request: FastifyRequest, agentId?: string) {
    const user = await requireUser(request);
    await store.requireAiProviderAdmin(user.id);
    const input = parse(configInput, request.body, "Check the agent name, instructions, provider, and channels.");
    if (input.enabled && !providers[input.provider.kind].configured) {
      throw new RequestError(422, "Configure the selected provider’s API key on the server before enabling the agent.");
    }
    const connections = input.connectors.map((connector) => ({ ...connector, url: connectorEndpoint(connector.url) }));
    if (new Set(connections.map(({ url }) => url)).size !== connections.length) {
      throw new RequestError(400, "Add each MCP server only once per agent.");
    }
    await Promise.all(connections.filter(({ tools }) => tools.length === 0).map(async ({ url, token, auth, oauthFlowId }) => {
      const saved = await store.builtInAgentConnectorCredentials(user.id, input.channelIds[0], url, agentId);
      if (saved && !saved.tools.length && !token && !oauthFlowId &&
          (auth === undefined || auth === (saved.oauth_state ? "oauth" : saved.token ? "bearer" : "none"))) return;
      const channelId = await store.builtInAgentConnectorPreviewChannel(user.id, input.channelIds, agentId, { url, oauthFlowId });
      const { tools } = await connectorCatalog(user.id, { url, token, auth, oauthFlowId, agentId, channelId });
      if (!tools.length) throw new RequestError(422, "This MCP server has no supported tools.");
    }));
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

  const scheduleRunsPath = `${path}/:agentId/channels/:channelId/schedule-runs`;
  app.get(scheduleRunsPath, async (request) => {
    const user = await requireUser(request);
    const { agentId, channelId } = parse(scheduleHistoryParams, request.params, "Choose an agent and channel.");
    return { runs: await store.listChannelAgentRuns(user.id, agentId, channelId) };
  });
  app.get(`${scheduleRunsPath}/:runId`, async (request) => {
    const user = await requireUser(request);
    const { agentId, channelId, runId } = parse(scheduleTraceParams, request.params, "Choose a run.");
    return store.readChannelAgentRunTrace(user.id, agentId, channelId, runId);
  });
  app.post(`${scheduleRunsPath}/test`, { bodyLimit: 1024 }, async (request, reply) => {
    const user = await requireUser(request);
    const { agentId, channelId } = parse(scheduleHistoryParams, request.params, "Choose an agent and channel.");
    const { idempotencyKey } = parse(scheduleTestInput, request.body, "Choose a valid test run ID.");
    const run = await store.enqueueChannelAgentTestRun(user.id, agentId, channelId, idempotencyKey);
    return reply.code(202).send({ run });
  });
  app.post(`${scheduleRunsPath}/:runId/publish`, { bodyLimit: 1024 }, async (request) => {
    const user = await requireUser(request);
    const { agentId, channelId, runId } = parse(scheduleTraceParams, request.params, "Choose a test run.");
    return { run: await store.publishChannelAgentTestRun(user.id, agentId, channelId, runId) };
  });

  app.get(runPath, async (request) => {
    const user = await requireUser(request);
    const { channelId, threadId } = parse(threadParams, request.params, "Choose a channel thread.");
    return { runs: await store.listBuiltInAgentRuns(user.id, channelId, threadId) };
  });
  app.post(`${runPath}/:runId/approval`, async (request) => {
    const { id } = await requireUser(request);
    const { channelId, threadId, runId } = parse(runParams, request.params, "Choose an agent run.");
    const { approvalId, decision, edits } = parse(approvalDecisionInput, request.body, "Check the edited draft and approve or decline the action.");
    return { run: await store.decideBuiltInAgentApproval(id, channelId, threadId, runId, approvalId, decision, edits) };
  });
  app.post(`${runPath}/:runId/approval/draft`, async (request) => {
    const { id } = await requireUser(request);
    const { channelId, threadId, runId } = parse(runParams, request.params, "Choose an agent run.");
    const input = parse(approvalDraftRevisionInput, request.body, "Enter revision instructions and check the edited draft.");
    const load = () => store.builtInAgentApprovalDraft(id, channelId, threadId, runId, input.approvalId);
    const { action, providerKind, providerModel } = await load();
    const provider = providers[providerKind];
    if (!provider.apiKey) throw new RequestError(503, "The agent’s model provider needs an API key on the server.");
    return reviseMcpApprovalDraft(action, {
      kind: providerKind, model: providerModel, baseUrl: provider.baseUrl, apiKey: provider.apiKey,
    }, input, async () => { await load(); });
  });
  for (const action of ["cancel", "retry"] as const) {
    app.post(`${runPath}/:runId/${action}`, async (request) => {
      const user = await requireUser(request);
      const { channelId, threadId, runId } = parse(runParams, request.params, "Choose an agent run.");
      return { run: await store.changeBuiltInAgentRun(user.id, channelId, threadId, runId, action) };
    });
  }
}

function builtInAgentContextDigest({ agent, thread, precedingReplies, request, workflow }:
  NonNullable<Awaited<ReturnType<ChatStore["readBuiltInAgentJob"]>>>) {
  // Existing mention checkpoints are bound to the original four-value context.
  return createHash("sha256").update(JSON.stringify([
    agent.revision, thread, precedingReplies, request, ...(workflow ? [workflow] : []),
  ])).digest("hex");
}

async function handleJob(store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry, job: BuiltInAgentJob,
  shutdown: AbortSignal, emitTyping: ReturnType<typeof createChatTyping>) {
  const startedAt = new Date();
  const timeout = AbortSignal.timeout(job.limits.timeoutMs + workerCleanupAllowance);
  const stopMonitor = new AbortController();
  const revoke = new AbortController();
  const signal = AbortSignal.any([shutdown, timeout, revoke.signal]);
  let reportWorking: ((active: boolean) => void) | undefined;
  const monitor = monitorAgentRun(async () => {
    const current = await store.mayRunBuiltInAgent(job);
    if (current && !stopMonitor.signal.aborted && !signal.aborted) reportWorking?.(true);
    return current;
  }, AbortSignal.any([signal, stopMonitor.signal]), revoke);
  let output: BuiltInAgentOutput;
  let steeringVersion: number | undefined;
  let contextDigest: string | undefined;
  try {
    const work = await store.readBuiltInAgentJob(job);
    if (!work) {
      await store.finishBuiltInAgentRun(job, { error: "The agent or conversation is no longer available.", retryable: false });
      return;
    }
    const { agent, thread, precedingReplies, request, connectors, workflow, event } = work;
    const automatic = Boolean(event);
    contextDigest = automatic ? undefined : builtInAgentContextDigest(work);
    const pending = !automatic && await store.builtInAgentApprovalForJob(job);
    const previous = pending && await readAgentCheckpoint<string>(secret, job.id, pending.checkpoint);
    if (previous && previous.context !== contextDigest) {
      throw new BuiltInAgentRuntimeError("The conversation changed. Ask the agent to propose the action again.", false);
    }
    steeringVersion = work.steeringVersion;
    const provider = providers[agent.provider_kind];
    if (!provider.apiKey) throw new BuiltInAgentRuntimeError("The agent’s model provider needs an API key on the server.", false);
    reportWorking = (active) => emitTyping({ id: agent.agent_id, name: agent.name, kind: "agent" },
      job.channel_id, job.thread_id, active, job.id);
    if (!signal.aborted) reportWorking(true);
    const authorize = async () => {
      signal.throwIfAborted();
      if (!await store.mayRunBuiltInAgent(job, connectors.length > 0)) throw new Error("The agent run is no longer available.");
    };
    const body = await runBuiltInAgent({
      name: agent.name,
      instructions: agent.instructions,
      limits: job.limits,
      workflowInvocation: Boolean(workflow),
      listenEvent: automatic,
      input: JSON.stringify({
        channel: { name: agent.channel_name, visibility: agent.visibility },
        threadUrl: new URL(`/threads/${encodeURIComponent(job.thread_id)}`, origin).href,
        thread,
        ...(event ? { event, ...(event.type !== "member_join" && { precedingMessages: precedingReplies }) }
          : { precedingReplies, request }),
        ...(workflow && { workflow }),
        currentTime: { timestamp: startedAt.toISOString(), timezone: "UTC" },
      }),
      // Generated Eldstad links and author names do not qualify as user-supplied public URLs.
      webContext: {
        requestText: [agent.instructions, workflow?.prompt ?? request.body],
        relatedText: [thread?.body, ...precedingReplies.map(({ body }) => body),
          ...(workflow ? [request.body, ...workflow.fields.map(({ value }) => String(value))] : [])],
      },
      web: !automatic && agent.web,
      signal,
      steering: automatic ? undefined : async () => {
        const { version, requests } = await store.readBuiltInAgentSteering(job);
        steeringVersion = version;
        return requests;
      },
      authorize,
      approval: automatic ? undefined : {
        ...(pending && previous && { resume: { state: previous.state, action: pending.action, decision: pending.decision } }),
        consume: async (action) => {
          if (!pending) return null;
          const current = await store.readBuiltInAgentJob(job);
          if (!current || contextDigest !== builtInAgentContextDigest(current)) return null;
          return store.consumeBuiltInAgentApproval(job, pending.id, action);
        },
      },
      provider: {
        kind: provider.kind, model: agent.provider_model, baseUrl: provider.baseUrl, apiKey: provider.apiKey,
      },
      connectors: await Promise.all(connectors.map(async ({ url, tools, token, oauth_state }) => ({
        url, tools, approvalBinding: agent.revision, token: token ? await symmetricDecrypt({ key: secret, data: token }) : undefined,
        ...(oauth_state && { oauth: mcpOAuthCredentials(store, secret, origin, { agentId: agent.agent_id, url }, { signal, authorize }) }),
      }))),
    });
    output = event ? channelAgentEventActions(body) : { body: body.trim().slice(0, 16_000) };
  } catch (error) {
    if (error instanceof AgentToolApprovalRequired && contextDigest && steeringVersion !== undefined && !shutdown.aborted) {
      const checkpoint = await sealAgentCheckpoint(secret, job.id, error.state, contextDigest);
      if (await store.pauseBuiltInAgentForApproval(job, { action: error.action, checkpoint }, steeringVersion)) return;
    }
    output = error instanceof BuiltInAgentRuntimeError ? { error: error.message, retryable: error.retryable }
      : error instanceof RequestError ? { error: error.message, retryable: false }
        : { error: timeout.aborted ? "The agent took too long to respond." : "The agent could not complete this request.", retryable: true };
  } finally {
    stopMonitor.abort();
    reportWorking?.(false);
    await monitor;
  }
  await store.finishBuiltInAgentRun(job, shutdown.aborted ? "requeue" : output, steeringVersion);
}

export async function runBuiltInAgentWorker(
  store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry, shutdown: AbortSignal, onError: () => void,
  emitTyping: ReturnType<typeof createChatTyping>,
) {
  while (!shutdown.aborted) {
    try {
      const job = await store.claimBuiltInAgentRun();
      if (job) {
        await handleJob(store, secret, origin, providers, job, shutdown, emitTyping);
        continue;
      }
    } catch {
      onError();
    }
    await wait(750, undefined, { signal: shutdown }).catch(() => {});
  }
}

const scheduleInterrupted = { code: "interrupted", message: "The worker stopped before this run finished." } as const;
const scheduleAccessChanged = { code: "access_revoked", message: "The schedule or channel access changed during this run." } as const;

async function handleScheduledJob(store: ChatStore, secret: string, origin: string, providers: AiProviderRegistry,
  job: ChannelAgentScheduleJob, shutdown: AbortSignal, onError: () => void) {
  const stopMonitor = new AbortController();
  const revoked = new AbortController();
  const deadline = AbortSignal.timeout(job.limits.timeoutMs + workerCleanupAllowance);
  const signal = AbortSignal.any([shutdown, revoked.signal, deadline]);
  const monitor = monitorAgentRun(() => store.mayRunChannelAgentSchedule(job),
    AbortSignal.any([signal, stopMonitor.signal]), revoked);
  let output: { body: string } | { error: string } | "requeue" = "requeue";
  let failure: ScheduledChannelAgentRun["error"];
  let traceAvailable = true;
  const trace = new AgentRunTrace(async (event) => {
    if (!traceAvailable) return;
    try {
      await store.recordChannelAgentRunEvent(job, event);
    } catch {
      traceAvailable = false;
      onError();
    }
  });
  try {
    const work = await store.readChannelAgentScheduleJob(job);
    if (work) {
      const { agent, connectors, schedule, lastSucceededFor, recentMessages } = work;
      const provider = providers[agent.provider_kind];
      if (!provider.apiKey) throw new BuiltInAgentRuntimeError("The agent’s model provider needs an API key on the server.", false,
        "provider_credentials");
      const authorize = async () => {
        signal.throwIfAborted();
        if (!await store.mayRunChannelAgentSchedule(job)) throw new Error("This channel schedule is no longer available.");
      };
      const body = await runBuiltInAgent({
        name: agent.name,
        instructions: agent.instructions,
        limits: job.limits,
        scheduled: true,
        trace,
        input: JSON.stringify({
          channel: { name: agent.channel_name, visibility: agent.visibility },
          task: schedule.prompt,
          recentMessages,
          scheduledFor: job.scheduledFor.toISOString(),
          lastSucceededFor: lastSucceededFor?.toISOString() ?? null,
          currentTime: { timestamp: new Date().toISOString(), timezone: schedule.timeZone },
        }),
        web: agent.web,
        webContext: { requestText: [agent.instructions, schedule.prompt] },
        signal,
        authorize,
        provider: { kind: provider.kind, model: agent.provider_model, baseUrl: provider.baseUrl, apiKey: provider.apiKey },
        connectors: await Promise.all(connectors.map(async ({ url, tools, token, oauth_state }) => ({
          url, tools, token: token ? await symmetricDecrypt({ key: secret, data: token }) : undefined,
          ...(oauth_state && { oauth: mcpOAuthCredentials(store, secret, origin, { agentId: agent.agent_id, url }, { signal, authorize }) }),
        }))),
      });
      const post = toUSVString(body.replaceAll("\u0000", "")).trim();
      if (!post) throw new BuiltInAgentRuntimeError("The scheduled agent returned no post.", true);
      output = { body: post };
    } else {
      failure = scheduleAccessChanged;
    }
  } catch (error) {
    failure = error instanceof BuiltInAgentRuntimeError ? { code: error.code, message: error.message }
      : deadline.aborted ? { code: "run_timeout", message: "The agent run timed out." }
      : { code: "unexpected", message: "The scheduled channel agent could not complete its run." };
    output = { error: failure.message };
  } finally {
    stopMonitor.abort();
    await monitor;
  }
  if (shutdown.aborted) {
    await store.finishChannelAgentSchedule(job, "requeue", scheduleInterrupted);
    return;
  }
  if (revoked.signal.aborted || failure?.code === "access_revoked") {
    await store.finishChannelAgentSchedule(job, "requeue", scheduleAccessChanged);
    return;
  }
  try {
    await store.finishChannelAgentSchedule(job, output, failure);
  } catch (error) {
    if (output === "requeue" || !("body" in output)) throw error;
    const completionFailure = job.trigger === "test"
      ? { code: "unexpected", message: "The agent finished but Eldstad could not save the preview." } as const
      : { code: "publication_failed", message: "The agent finished but Eldstad could not publish the post." } as const;
    onError();
    await store.finishChannelAgentSchedule(job, { error: completionFailure.message }, completionFailure);
  }
}

export async function runScheduledChannelAgentWorker(store: ChatStore, secret: string, origin: string,
  providers: AiProviderRegistry, shutdown: AbortSignal, onError: () => void) {
  let pruneAfter = 0;
  while (!shutdown.aborted) {
    if (Date.now() >= pruneAfter) {
      pruneAfter = Date.now() + 60 * 60_000;
      await store.pruneChannelAgentRuns().catch(onError);
    }
    try {
      const job = await store.claimChannelAgentSchedule() ?? await store.claimChannelAgentTestRun();
      if (job) {
        await handleScheduledJob(store, secret, origin, providers, job, shutdown, onError);
        continue;
      }
    } catch {
      onError();
    }
    await wait(2_000, undefined, { signal: shutdown }).catch(() => {});
  }
}
