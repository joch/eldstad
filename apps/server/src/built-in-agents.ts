import { setTimeout as wait } from "node:timers/promises";
import type { ChatUser } from "@eldstad/protocol";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  BuiltInAgentRuntimeError, builtInAgentWebSearchAvailable, parseBuiltInAgentUrl, runBuiltInAgent, testBuiltInAgentProvider,
} from "./built-in-agent-runtime.js";
import { RequestError, type BuiltInAgentJob, type ChatStore } from "./store.js";

const path = "/api/workspace/built-in-agent";
const runPath = "/api/chat/channels/:channelId/threads/:threadId/agent-runs";
const uuid = z.uuid().transform((id) => id.toLowerCase());
const threadParams = z.object({ channelId: uuid, threadId: uuid });
const runParams = threadParams.extend({ runId: uuid });
const secretInput = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
const providerInput = z.strictObject({
  kind: z.enum(["openai", "opper"]),
  model: z.string().trim().min(1).max(200),
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: secretInput.optional(),
});
const configInput = z.strictObject({
  name: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/),
  instructions: z.string().trim().min(1).max(8_000),
  channelId: uuid,
  enabled: z.boolean(),
  provider: providerInput,
  web: z.boolean(),
  connector: z.strictObject({
    url: z.string().trim().min(1).max(2048),
    tools: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/)).min(1).max(12),
    token: secretInput.optional(),
  }).optional(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new RequestError(400, message);
  return result.data;
}

function endpoint(input: string, base = false): string {
  try {
    const url = parseBuiltInAgentUrl(input);
    if (url.search || url.hash) throw new Error();
    return base ? url.href.replace(/\/$/, "") : url.href;
  } catch {
    throw new RequestError(400, "Enter a public HTTPS URL without credentials, a query, or a fragment.");
  }
}

export function registerBuiltInAgentRoutes(
  app: FastifyInstance, store: ChatStore, secret: string, requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  app.get(path, async (request) => ({
    ...await store.getBuiltInAgentSettings((await requireUser(request)).id),
    webSearchAvailable: builtInAgentWebSearchAvailable(),
  }));

  app.put(path, async (request) => {
    const user = await requireUser(request);
    const input = parse(configInput, request.body, "Check the agent name, instructions, provider, and channel.");
    const provider = {
      ...input.provider,
      baseUrl: endpoint(input.provider.baseUrl, true),
      apiKey: input.provider.apiKey ? await symmetricEncrypt({ key: secret, data: input.provider.apiKey }) : undefined,
    };
    const connector = input.connector && {
      url: endpoint(input.connector.url),
      tools: [...new Set(input.connector.tools)],
      token: input.connector.token ? await symmetricEncrypt({ key: secret, data: input.connector.token }) : undefined,
    };
    return { ...await store.setBuiltInAgent(user.id, { ...input, provider, connector }),
      webSearchAvailable: builtInAgentWebSearchAvailable() };
  });

  app.post(`${path}/test`, async (request) => {
    const user = await requireUser(request);
    const provider = parse(providerInput, request.body, "Enter the provider, model, and base URL.");
    provider.baseUrl = endpoint(provider.baseUrl, true);
    const savedKey = await store.builtInAgentTestKey(user.id, provider);
    const apiKey = provider.apiKey ?? (savedKey && await symmetricDecrypt({ key: secret, data: savedKey }));
    if (!apiKey) throw new RequestError(422, "Enter an API key for this provider URL.");
    try {
      await testBuiltInAgentProvider({ ...provider, apiKey }, AbortSignal.timeout(25_000));
    } catch (error) {
      throw new RequestError(422, error instanceof BuiltInAgentRuntimeError ? error.message
        : "The provider test failed. Check the URL, API key, model, and streamed tool-call support.");
    }
    return { ok: true };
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

async function handleJob(store: ChatStore, secret: string, job: BuiltInAgentJob, shutdown: AbortSignal) {
  const timeout = AbortSignal.timeout(75_000);
  const stopMonitor = new AbortController();
  const revoke = new AbortController();
  const signal = AbortSignal.any([shutdown, timeout, revoke.signal]);
  const monitor = monitorJob(store, job, AbortSignal.any([signal, stopMonitor.signal]), revoke)
    .catch(() => revoke.abort());
  let output: { body: string } | { error: string; retryable: boolean };
  try {
    const work = await store.readBuiltInAgentJob(job);
    if (!work) {
      await store.finishBuiltInAgentRun(job, { error: "The agent or conversation is no longer available.", retryable: false });
      return;
    }
    const { agent, input } = work;
    const body = await runBuiltInAgent({
      name: agent.name,
      instructions: agent.instructions,
      input,
      web: agent.web,
      signal,
      authorize: async () => {
        signal.throwIfAborted();
        if (!await store.mayRunBuiltInAgent(job)) throw new Error("The agent run is no longer available.");
      },
      provider: {
        kind: agent.provider_kind, model: agent.provider_model, baseUrl: agent.provider_url,
        apiKey: await symmetricDecrypt({ key: secret, data: agent.provider_key }),
      },
      ...(agent.connector_url && { connector: {
        url: agent.connector_url, tools: agent.connector_tools,
        token: agent.connector_token ? await symmetricDecrypt({ key: secret, data: agent.connector_token }) : undefined,
      } }),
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
  await store.finishBuiltInAgentRun(job, shutdown.aborted ? "requeue" : output);
}

export async function runBuiltInAgentWorker(store: ChatStore, secret: string, shutdown: AbortSignal, onError: () => void) {
  while (!shutdown.aborted) {
    try {
      const job = await store.claimBuiltInAgentRun();
      if (job) {
        await handleJob(store, secret, job, shutdown);
        continue;
      }
    } catch {
      onError();
    }
    await wait(750, undefined, { signal: shutdown }).catch(() => {});
  }
}
