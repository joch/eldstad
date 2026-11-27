import { setTimeout as wait } from "node:timers/promises";
import { personalAgentQuestionLimit, type ChatUser, type PersonalAgentOrigin, type PersonalAgentResponse,
  type PersonalAgentRun } from "@eldstad/protocol";
import { symmetricDecrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AiProviderRegistry } from "./ai-providers.js";
import { approvalDecisionInput, approvalDraftRevisionInput, readAgentCheckpoint, sealAgentCheckpoint } from "./agent-approval-checkpoint.js";
import { reviseMcpApprovalDraft } from "./agent-approval-draft.js";
import { boundMcpOAuthCredentials } from "./built-in-agent-oauth-credentials.js";
import { personalMcpOAuthCallbackPath } from "./built-in-agent-oauth.js";
import { BuiltInAgentRuntimeError, runPersonalAgentModel, type BuiltInAgentProvider } from "./built-in-agent-runtime.js";
import { AgentToolApprovalRequired } from "./mcp-agent-approval.js";
import type { PersonalAgentJob, PersonalAgentStore, PersonalConnectorGrant } from "./personal-agent-store.js";
import { nextTaskRun, taskScheduleFields, taskScheduleInput } from "./personal-agent-task-clock.js";
import { RequestError, type ChatStore } from "./store.js";

const uuid = z.uuid().transform((value) => value.toLowerCase());
const nameInput = z.strictObject({ name: z.string().trim().max(32).regex(/^[^\x00-\x1f\x7f]*$/) });
const askInput = z.strictObject({
  idempotencyKey: uuid,
  question: z.string().trim().min(1).max(personalAgentQuestionLimit).refine((text) => !text.includes("\u0000")),
  origin: z.strictObject({ kind: z.enum(["local", "shared"]), channelId: uuid, threadId: uuid.optional() }).optional(),
});
const route = "/api/personal-agent";
const tasksRoute = `${route}/tasks`;
const createTaskInput = z.strictObject({ idempotencyKey: uuid, task: taskScheduleInput });
const taskPauseInput = z.strictObject({ paused: z.boolean() });
const maxSearchSources = 12;
const sourceUnavailable = "The conversation or source changed while the agent was working. Try again.";

type ChannelContext = Awaited<ReturnType<ChatStore["personalAgentChannelContext"]>>;
type SourceMessage = NonNullable<Awaited<ReturnType<ChatStore["readPersonalAgentSource"]>>>;
type ContextReader = (userId: string, channelId: string, threadId?: string, sourceIds?: string[]) => Promise<ChannelContext>;

export function readPersonalAgentProvider(providers: AiProviderRegistry | undefined, env: NodeJS.ProcessEnv): BuiltInAgentProvider | undefined {
  const kind = env.ELDSTAD_PERSONAL_AGENT_PROVIDER?.trim();
  const model = env.ELDSTAD_PERSONAL_AGENT_MODEL?.trim();
  if (!providers || (kind !== "openai" && kind !== "opper") || !model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) return;
  const { baseUrl, apiKey } = providers[kind];
  if (apiKey) return { kind, baseUrl, apiKey, model };
}

export function personalAgentContext(store: ChatStore, peerContext: ContextReader) {
  return (userId: string, origin: PersonalAgentOrigin, sourceIds?: string[]): Promise<ChannelContext> => origin.kind === "local"
    ? store.personalAgentChannelContext(userId, origin.channelId, origin.threadId, sourceIds)
    : peerContext(userId, origin.channelId, origin.threadId, sourceIds);
}

type ReadContext = ReturnType<typeof personalAgentContext>;
type PersonalApprovalContext = {
  conversation?: ChannelContext;
  sources: SourceMessage[];
  grants: PersonalConnectorGrant[];
};

export function registerPersonalAgentRoutes(app: FastifyInstance, store: PersonalAgentStore,
  provider: BuiltInAgentProvider | undefined, readContext: ReadContext, requireUser: (request: FastifyRequest) => Promise<ChatUser>, chat: ChatStore) {
  app.get(route, async (request): Promise<PersonalAgentResponse> => {
    const user = await requireUser(request);
    return { available: Boolean(provider), ...await store.get(user.id) };
  });
  app.get<{ Params: { runId: string } }>(`${route}/runs/:runId`, async (request) => ({
    run: await store.getRun((await requireUser(request)).id, checked(uuid, request.params.runId)),
  }));
  app.post<{ Params: { runId: string } }>(`${route}/runs/:runId/approval`, async (request) => {
    const { id } = await requireUser(request);
    if (!provider) throw new RequestError(503, "Personal agents need a configured AI provider and model.");
    const input = approvalDecisionInput.safeParse(request.body);
    if (!input.success) throw new RequestError(400, "Check the edited draft and approve or decline the action.");
    const { approvalId, decision, edits } = input.data;
    return { run: await store.decideApproval(id, checked(uuid, request.params.runId), approvalId, decision, edits) };
  });
  app.post<{ Params: { runId: string } }>(`${route}/runs/:runId/approval/draft`, async (request) => {
    const { id } = await requireUser(request);
    if (!provider) throw new RequestError(503, "Personal agents need a configured AI provider and model.");
    const input = approvalDraftRevisionInput.safeParse(request.body);
    if (!input.success) throw new RequestError(400, "Enter revision instructions and check the edited draft.");
    const runId = checked(uuid, request.params.runId);
    const load = () => store.personalApprovalDraft(id, runId, input.data.approvalId);
    const action = await load();
    return reviseMcpApprovalDraft(action, provider, input.data, async () => { await load(); });
  });
  app.put(route, async (request) => {
    const user = await requireUser(request);
    const input = nameInput.safeParse(request.body);
    if (!input.success) throw new RequestError(400, "Enter an agent name of up to 32 characters.");
    return { agent: await store.save(user.id, input.data.name || "Agent") };
  });
  app.post(`${route}/runs`, async (request, reply) => {
    const user = await requireUser(request);
    if (!provider) throw new RequestError(503, "Personal agents need a configured AI provider and model.");
    const input = askInput.safeParse(request.body);
    if (!input.success) throw new RequestError(400, "Enter a valid question and conversation.");
    const { idempotencyKey, question, origin } = input.data;
    const destination = origin && { ...origin, label: (await readContext(user.id, origin)).label };
    const run = await store.enqueue(user.id, { idempotencyKey, question, origin: destination });
    return reply.code(202).send({ run });
  });

  const taskId = (id: string) => checked(uuid, id);
  const next = (input: z.infer<typeof taskScheduleFields>) => {
    const date = nextTaskRun(input, new Date());
    if (!date) throw new RequestError(400, "Choose a future date and time.");
    return date;
  };
  const checkSource = async (userId: string, input: { channelId?: string }) => {
    if (!provider) throw new RequestError(503, "Personal agents need a configured AI provider and model.");
    if (input.channelId) await chat.checkPersonalTaskChannel(userId, input.channelId);
  };

  app.get(tasksRoute, async (request) => ({ tasks: await store.listTasks((await requireUser(request)).id) }));
  app.post(`${tasksRoute}/preview`, async (request) => {
    await requireUser(request);
    const input = checked(taskScheduleFields, request.body);
    return { nextRunAt: nextTaskRun(input, new Date())?.toISOString() ?? null };
  });
  app.post(tasksRoute, async (request, reply) => {
    const { id } = await requireUser(request);
    const { task, idempotencyKey } = checked(createTaskInput, request.body);
    await checkSource(id, task);
    return reply.code(201).send({ task: await store.createTask(id, task, nextTaskRun(task, new Date()), idempotencyKey) });
  });
  app.put<{ Params: { taskId: string } }>(`${tasksRoute}/:taskId`, async (request) => {
    const { id } = await requireUser(request);
    const task = checked(taskScheduleInput, request.body);
    await checkSource(id, task);
    return { task: await store.updateTask(id, taskId(request.params.taskId), task, next(task)) };
  });
  app.post<{ Params: { taskId: string } }>(`${tasksRoute}/:taskId/pause`, async (request) => {
    const { id } = await requireUser(request);
    const { paused } = checked(taskPauseInput, request.body);
    if (!paused) await checkSource(id, {});
    return { task: await store.setTaskPaused(id, taskId(request.params.taskId), paused, nextTaskRun) };
  });
  app.delete<{ Params: { taskId: string } }>(`${tasksRoute}/:taskId`, async (request, reply) => {
    await store.deleteTask((await requireUser(request)).id, taskId(request.params.taskId));
    return reply.code(204).send();
  });
}

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RequestError(400, "Check the task name, instructions, date, time, and time zone.");
  return result.data;
}

function sameMessage(first: ChannelContext["messages"][number], second: ChannelContext["messages"][number]) {
  return first.href === second.href && first.author === second.author && first.body === second.body && first.createdAt === second.createdAt;
}

async function answerPersonalQuestion(job: PersonalAgentJob, store: PersonalAgentStore, chat: ChatStore,
  secret: string, origin: string, provider: BuiltInAgentProvider, readContext: ReadContext, signal: AbortSignal) {
  const pending = await store.approvalForJob(job);
  const previous = pending && await readAgentCheckpoint<PersonalApprovalContext>(secret, job.id, pending.checkpoint);
  const originals = new Map<string, SourceMessage>(previous?.context.sources.map((source) => [source.id, source]));
  const destination = job.origin;
  const scheduled = job.scheduled;
  const until = job.scheduledUntil && new Date(job.scheduledUntil);
  const messageWindow = until ? { until, since: new Date(Math.max(until.getTime() - 7 * 86_400_000,
    job.scheduledSince ? Date.parse(job.scheduledSince) : until.getTime() - 86_400_000)) } : undefined;
  const channelContext = destination && (previous ? previous.context.conversation : await readContext(job.userId, destination));
  if (destination && !channelContext) throw new BuiltInAgentRuntimeError(sourceUnavailable, false);
  const channelSourceIds = channelContext?.messages.map(({ id }) => id);
  const authorize = async () => {
    signal.throwIfAborted();
    if (!await store.mayRun(job)) throw new BuiltInAgentRuntimeError("Your agent no longer has access to this request.", false);
    if (job.taskChannelId) await chat.checkPersonalTaskChannel(job.userId, job.taskChannelId);
    if (destination && channelContext) {
      const current = await readContext(job.userId, destination, channelSourceIds);
      if (current.label !== channelContext.label
        || !channelContext.messages.every((message) => current.messages.some((entry) => sameMessage(message, entry)))) {
        throw new BuiltInAgentRuntimeError(sourceUnavailable, true);
      }
    }
    const sourcesStillReadable = await Promise.all([...originals].map(async ([id, previous]) => {
      const current = await chat.readPersonalAgentSource(job.userId, id);
      return current && sameMessage(current, previous);
    }));
    if (sourcesStillReadable.some((allowed) => !allowed)) throw new BuiltInAgentRuntimeError(sourceUnavailable, true);
  };
  function sourceContext(entry: SourceMessage) {
    const { id, author, body, createdAt, label } = entry;
    return { source: [...originals.keys()].indexOf(id) + 1, author, body, createdAt, label };
  }
  const search = destination ? undefined : async (query: string) => {
    const { results } = await chat.searchMessages(job.userId, query, job.taskChannelId, messageWindow);
    const matches = [];
    for (const { messageId } of results.slice(0, 5)) {
      let entry = originals.get(messageId);
      if (!entry && originals.size < maxSearchSources) {
        entry = await chat.readPersonalAgentSource(job.userId, messageId);
        if (entry) originals.set(messageId, entry);
      }
      if (entry) matches.push(sourceContext(entry));
    }
    return { matches };
  };
  const recent = messageWindow && !previous ? await chat.personalTaskRecentMessages(job.userId, messageWindow, job.taskChannelId) : [];
  for (const entry of recent) originals.set(entry.id, entry);
  const configured = await store.personalConnectorsForRun(job);
  const grants = destination || scheduled ? configured.filter(({ tools }) => tools.length === 0) : configured;
  const grantRevisions = grants.map(({ url, revision }) => ({ url, revision }));
  if (previous && JSON.stringify(previous.context.grants) !== JSON.stringify(grantRevisions)) {
    throw new BuiltInAgentRuntimeError("Your MCP connections changed. Ask the agent to propose the action again.", false);
  }
  const connectors = await Promise.all(grants.map(async (grant) => {
    const { url, tools, token, oauth_state, revision } = grant;
    const authorizeConnector = async () => {
      await authorize();
      await store.authorizePersonalConnector(job, grant);
    };
    const binding = { userId: job.userId, workspaceId: job.workspaceId, url, revision };
    return {
      url, tools, approvalBinding: revision, token: token ? await symmetricDecrypt({ key: secret, data: token }) : undefined,
      authorize: authorizeConnector,
      ...(oauth_state && { oauth: boundMcpOAuthCredentials((change) => store.withPersonalAgentOAuth(binding, change),
        secret, origin, url, { signal, authorize: authorizeConnector }, personalMcpOAuthCallbackPath) }),
    };
  }));
  const authorizeModel = async () => {
    await authorize();
    // A changed grant must also stop delivery of an answer using results already retrieved.
    await Promise.all(grants.map((grant) => store.authorizePersonalConnector(job, grant)));
  };
  let response: string;
  try {
    response = await runPersonalAgentModel({
      provider, authorize: authorizeModel, signal, search, scheduled: Boolean(scheduled), connectors,
      approval: {
        ...(previous && pending && { resume: { state: previous.state, action: pending.action, decision: pending.decision } }),
        consume: async (action) => {
          const grant = grantRevisions.find(({ url }) => url === action.serverUrl);
          if (!pending || !grant) return null;
          await authorizeModel();
          return store.consumeApproval(job, pending.id, action, grant);
        },
      },
      input: JSON.stringify({ question: job.question, currentTime: new Date().toISOString(),
        ...(channelContext ? { conversation: channelContext.label,
          messages: channelContext.messages.map(({ author, body, createdAt }) => ({ author, body, createdAt })) }
          : messageWindow ? { scheduledTask: scheduled?.name, lookBackSince: messageWindow.since.toISOString(),
            lookBackUntil: messageWindow.until.toISOString(), recentMessages: recent.map(sourceContext) }
            : { earlierQuestions: await store.previousQuestions(job) }),
      }),
    });
  } catch (error) {
    if (error instanceof AgentToolApprovalRequired && !signal.aborted) {
      await authorizeModel();
      const grant = grantRevisions.find(({ url }) => url === error.action.serverUrl);
      if (grant) {
        const checkpoint = await sealAgentCheckpoint<PersonalApprovalContext>(secret, job.id, error.state,
          { conversation: channelContext, sources: [...originals.values()], grants: grantRevisions });
        if (await store.pauseForApproval(job, { action: error.action, checkpoint, grant })) return;
      }
    }
    throw error;
  }
  if (grants.length) await authorizeModel();
  const answer = response.replaceAll("\u0000", "").trim();
  if (!answer) throw new BuiltInAgentRuntimeError("The model returned no reply.", true);
  const sources: NonNullable<PersonalAgentRun["sources"]> = [];
  const cited = [...new Set([...answer.matchAll(/\[(\d{1,2})\]/g)].map((match) => Number(match[1])))].slice(0, 5);
  const entries = [...originals.values()];
  for (const number of cited) {
    const entry = entries[number - 1];
    if (entry) sources.push({ label: `[${number}] ${entry.label}`, href: new URL(entry.href, origin).href });
  }
  return {
    answer: destination ? answer.slice(0, personalAgentQuestionLimit) : answer,
    ...(sources.length && { sources }),
    ...(grants.length && { connectorGrants: grantRevisions }),
  };
}

export async function runPersonalAgentWorker(store: PersonalAgentStore, chat: ChatStore, secret: string, origin: string,
  provider: BuiltInAgentProvider, readContext: ReadContext, shutdown: AbortSignal, onError: () => void) {
  let nextSweep = 0;
  while (!shutdown.aborted) {
    try {
      if (Date.now() >= nextSweep) {
        nextSweep = Date.now() + 5_000;
        await store.enqueueDueTasks(nextTaskRun);
      }
      const job = await store.claim();
      if (job) {
        let result: Awaited<ReturnType<typeof answerPersonalQuestion>> | { error: string };
        try {
          result = await answerPersonalQuestion(job, store, chat, secret, origin, provider, readContext, shutdown);
        } catch (error) {
          result = { error: error instanceof BuiltInAgentRuntimeError || error instanceof RequestError
            ? error.message : "The agent could not complete this request." };
        }
        if (!shutdown.aborted && result) await store.finish(job, result);
        continue;
      }
    } catch {
      onError();
    }
    await wait(750, undefined, { signal: shutdown }).catch(() => {});
  }
}
