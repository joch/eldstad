import { setTimeout as wait } from "node:timers/promises";
import { toUSVString } from "node:util";
import { composerDraftTextLimit, personalAgentQuestionLimit, personalAgentWritingDraftLimit, type ChatUser,
  type PersonalAgentOrigin, type PersonalAgentResponse, type PersonalAgentRun, type PersonalAgentWritingDraft,
  type PersonalAgentWritingDraftContent } from "@eldstad/protocol";
import { symmetricDecrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AiProviderRegistry } from "./ai-providers.js";
import { monitorAgentRun, recentAgentMessages, type AgentConversationMessage } from "./agent-conversation.js";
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
  origin: z.strictObject({
    kind: z.enum(["local", "shared"]), channelId: uuid, threadId: uuid.optional(),
    surface: z.literal("chat").optional(), messageId: uuid.optional(),
  }).refine(({ surface, threadId, messageId }) => surface === "chat" ? Boolean(threadId) : !messageId).optional(),
  draftId: uuid.optional(),
}).refine(({ draftId, origin }) => !draftId || !origin || origin.surface === "chat");
const draftRevision = z.number().int().min(1).max(2_147_483_646);
const writingDraftText = z.string().max(personalAgentWritingDraftLimit)
  .refine((text) => !text.includes("\u0000") && toUSVString(text) === text);
const route = "/api/personal-agent";
const tasksRoute = `${route}/tasks`;
const createTaskInput = z.strictObject({ idempotencyKey: uuid, task: taskScheduleInput });
const taskPauseInput = z.strictObject({ paused: z.boolean() });
const taskRunInput = z.strictObject({ idempotencyKey: uuid });
const maxSearchSources = 12;
const maxHistorySources = 36;
const sourceUnavailable = "The conversation or source changed while the agent was working. Try again.";

type ChannelContext = Awaited<ReturnType<ChatStore["personalAgentChannelContext"]>>;
type SourceMessage = NonNullable<Awaited<ReturnType<ChatStore["readPersonalAgentSource"]>>>;
type ContextReader = (userId: string, channelId: string, threadId?: string, sourceIds?: string[], messageId?: string) => Promise<ChannelContext>;
type HistorySourceReader = (ids: string[]) => Promise<(SourceMessage | undefined)[]>;

export function readPersonalAgentProvider(providers: AiProviderRegistry | undefined, env: NodeJS.ProcessEnv): BuiltInAgentProvider | undefined {
  const kind = env.ELDSTAD_PERSONAL_AGENT_PROVIDER?.trim();
  const model = env.ELDSTAD_PERSONAL_AGENT_MODEL?.trim();
  if (!providers || (kind !== "openai" && kind !== "opper") || !model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) return;
  const { baseUrl, apiKey } = providers[kind];
  if (apiKey) return { kind, baseUrl, apiKey, model };
}

type ReadPersonalAgentProvider = () => Promise<BuiltInAgentProvider | undefined>;

export async function requirePersonalAgentProvider(readProvider: ReadPersonalAgentProvider): Promise<BuiltInAgentProvider> {
  const provider = await readProvider();
  if (!provider) throw new RequestError(503, "Personal agents need a configured AI provider and model.");
  return provider;
}

export function personalAgentContext(store: ChatStore, peerContext: ContextReader) {
  return (userId: string, origin: PersonalAgentOrigin, sourceIds?: string[]): Promise<ChannelContext> => origin.kind === "local"
    ? store.personalAgentChannelContext(userId, origin.channelId, origin.threadId, sourceIds, origin.messageId, origin.surface === "chat")
    : peerContext(userId, origin.channelId, origin.threadId, sourceIds, origin.messageId);
}

type ReadContext = ReturnType<typeof personalAgentContext>;
type PersonalApprovalContext = {
  conversation?: ChannelContext;
  sources: SourceMessage[];
  historySources?: SourceMessage[];
  historyCitationCount?: number;
  grants: PersonalConnectorGrant[];
  writingDraft?: PersonalAgentWritingDraftContent;
  writingDraftStartsNew?: boolean;
};
type DraftThread = NonNullable<PersonalAgentWritingDraft["thread"]>;

export function registerPersonalAgentRoutes(app: FastifyInstance, store: PersonalAgentStore,
  readProvider: ReadPersonalAgentProvider, readContext: ReadContext, requireUser: (request: FastifyRequest) => Promise<ChatUser>, chat: ChatStore) {
  app.get(route, async (request): Promise<PersonalAgentResponse> => {
    const user = await requireUser(request);
    return { available: Boolean(await readProvider()), ...await store.get(user.id) };
  });
  app.get<{ Params: { runId: string } }>(`${route}/runs/:runId`, async (request) => ({
    run: await store.getRun((await requireUser(request)).id, checked(uuid, request.params.runId)),
  }));
  for (const action of ["cancel", "retry"] as const) {
    app.post<{ Params: { runId: string } }>(`${route}/runs/:runId/${action}`, async (request) => {
      const { id } = await requireUser(request);
      const parsed = uuid.safeParse(request.params.runId);
      if (!parsed.success) throw new RequestError(400, "Choose a personal agent run.");
      if (action === "retry") {
        await requirePersonalAgentProvider(readProvider);
        const run = await store.getRun(id, parsed.data);
        if (run.retryable && run.origin) await readContext(id, run.origin);
      }
      return { run: await store.changeRun(id, parsed.data, action) };
    });
  }
  app.post<{ Params: { runId: string } }>(`${route}/runs/:runId/approval`, async (request) => {
    const { id } = await requireUser(request);
    await requirePersonalAgentProvider(readProvider);
    const input = approvalDecisionInput.safeParse(request.body);
    if (!input.success) throw new RequestError(400, "Check the edited draft and approve or decline the action.");
    const { approvalId, decision, edits } = input.data;
    return { run: await store.decideApproval(id, checked(uuid, request.params.runId), approvalId, decision, edits) };
  });
  app.post<{ Params: { runId: string } }>(`${route}/runs/:runId/approval/draft`, async (request) => {
    const { id } = await requireUser(request);
    const provider = await requirePersonalAgentProvider(readProvider);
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
  const writingDraftRoute = `${route}/writing-drafts/:draftId`;
  app.put<{ Params: { draftId: string } }>(writingDraftRoute, async (request) => {
    const user = await requireUser(request);
    const input = z.strictObject({ revision: draftRevision, text: writingDraftText }).safeParse(request.body);
    const id = uuid.safeParse(request.params.draftId);
    if (!id.success || !input.success) throw new RequestError(400, "Check the draft text and try again.");
    return { draft: await store.editWritingDraft(user.id, id.data, input.data.revision, input.data.text) };
  });
  app.post<{ Params: { draftId: string } }>(`${writingDraftRoute}/thread-draft`, async (request) => {
    const user = await requireUser(request);
    const input = z.strictObject({ revision: draftRevision }).safeParse(request.body);
    const id = uuid.safeParse(request.params.draftId);
    if (!id.success || !input.success) throw new RequestError(400, "Check the draft and try again.");
    const draft = await store.getWritingDraft(user.id, id.data);
    if (draft.revision !== input.data.revision) throw new RequestError(409, "The draft changed. Review the latest version and try again.");
    if (!draft.thread) throw new RequestError(409, "This draft does not have a thread destination.");
    if (!draft.text.trim() || draft.text.length > composerDraftTextLimit) {
      throw new RequestError(422, `Enter a reply of up to ${composerDraftTextLimit.toLocaleString("en")} characters.`);
    }
    const saved = await chat.writeComposerDraft(user.id, { kind: "local", ...draft.thread }, "empty", { text: draft.text });
    if (saved.conflict) throw new RequestError(409, "This thread already has a reply draft. Open the thread to keep editing it.");
    return { thread: draft.thread, draft: saved.draft };
  });
  app.post(`${route}/runs`, async (request, reply) => {
    const user = await requireUser(request);
    await requirePersonalAgentProvider(readProvider);
    const input = askInput.safeParse(request.body);
    if (!input.success) throw new RequestError(400, "Enter a valid question and conversation.");
    const { idempotencyKey, question, origin, draftId } = input.data;
    const destination = origin && { ...origin, label: (await readContext(user.id, origin)).label };
    const run = await store.enqueue(user.id, { idempotencyKey, question, origin: destination, draftId });
    return reply.code(202).send({ run });
  });

  const taskId = (id: string) => checked(uuid, id);
  const next = (input: z.infer<typeof taskScheduleFields>) => {
    const date = nextTaskRun(input, new Date());
    if (!date && input.recurrence !== "manual") throw new RequestError(400, "Choose a future date and time.");
    return date;
  };
  const checkSource = async (userId: string, input: { channelId?: string }) => {
    await requirePersonalAgentProvider(readProvider);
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
  app.post<{ Params: { taskId: string } }>(`${tasksRoute}/:taskId/runs`, async (request, reply) => {
    const { id } = await requireUser(request);
    const { idempotencyKey } = checked(taskRunInput, request.body);
    await requirePersonalAgentProvider(readProvider);
    return reply.code(202).send(await store.runTaskNow(id, taskId(request.params.taskId), idempotencyKey));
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

function sameThread(left: DraftThread, right: DraftThread | undefined) {
  return left.channelId === right?.channelId && left.threadId === right.threadId;
}

async function draftReplyThread(job: PersonalAgentJob, chat: ChatStore, origin: string): Promise<DraftThread | undefined> {
  const links = new Map<string, DraftThread>();
  for (const match of job.question.matchAll(/(?:https?:\/\/[^\s<>()\]]+|(?<![\w./])\/(?:threads|messages)\/[\da-f-]+)/gi)) {
    const url = URL.parse(match[0], origin);
    if (!url || url.origin !== origin) continue;
    const path = /^\/(threads|messages)\/([^/]+)\/?$/.exec(url.pathname.replace(/[.,!?;]+$/, ""));
    const id = uuid.safeParse(path?.[2]);
    if (!path || !id.success) continue;
    const thread = path[1] === "messages" ? (await chat.readPersonalAgentSource(job.userId, id.data))?.thread
      : await chat.findChannelForLink(job.userId, "threads", id.data)
        .then((channelId) => ({ channelId, threadId: id.data })).catch((error: unknown) => unavailableDraftThread(error));
    if (thread) links.set(thread.threadId, thread);
  }
  if (links.size === 1) return links.values().next().value;
  if (links.size === 0) return job.writingDraft?.thread;
}

function unavailableDraftThread(error: unknown): undefined {
  if (!(error instanceof RequestError) || (error.statusCode !== 404 && error.statusCode !== 409)) throw error;
  return undefined;
}

async function personalHistory(job: PersonalAgentJob, store: PersonalAgentStore, readSources: HistorySourceReader,
  grants: PersonalConnectorGrant[], originals: Map<string, SourceMessage>, historySources: Map<string, SourceMessage>) {
  const currentGrants = new Map(grants.map(({ url, revision }) => [url, revision]));
  const reads = new Map<string, SourceMessage | undefined>();
  const accepted: { exchange: Awaited<ReturnType<PersonalAgentStore["previousExchanges"]>>[number]; refs: Map<string, string> }[] = [];
  for (const exchange of (await store.previousExchanges(job)).reverse()) {
    if (exchange.exchange_context?.connectorGrants.some(({ url, revision }) => currentGrants.get(url) !== revision)) continue;
    const refs = new Map<string, string>();
    for (const { href, label } of exchange.sources) {
      const url = URL.parse(href);
      const path = url?.pathname.match(/^\/messages\/([^/]+)$/);
      const messageId = url?.pathname.startsWith("/shared/") ? url.searchParams.get("message") : path?.[1];
      const id = uuid.safeParse(messageId);
      const number = /^\[(\d{1,2})\]/.exec(label)?.[1];
      if (id.success && number) refs.set(number, id.data);
    }
    if (refs.size !== exchange.sources.length) continue;
    const ids = new Set([...(exchange.exchange_context?.messageIds ?? []), ...refs.values()]);
    if (new Set([...historySources.keys(), ...ids]).size > maxHistorySources) continue;
    const unread = [...ids].filter((id) => !reads.has(id));
    if (unread.length) {
      const found = await readSources(unread);
      unread.forEach((id, index) => reads.set(id, found[index]));
    }
    const sources = [...ids].map((id) => reads.get(id));
    if (sources.some((source) => !source)) continue;
    for (const source of sources) if (source) historySources.set(source.id, source);
    accepted.push({ exchange, refs });
  }
  const messages = accepted.reverse().flatMap(({ exchange, refs }): AgentConversationMessage[] => {
    for (const id of refs.values()) originals.set(id, historySources.get(id)!);
    const ids = [...originals.keys()];
    const createdAt = exchange.created_at.toISOString();
    const answer = exchange.answer.replace(/\[(\d{1,2})\]/g, (match, number: string) => {
      const id = refs.get(number);
      return id ? `[${ids.indexOf(id) + 1}]` : match;
    });
    return [
      { author: { kind: "person", name: "Requester" }, body: exchange.question, createdAt },
      { author: { kind: "agent", name: "Personal agent" }, body: answer, createdAt },
    ];
  });
  return recentAgentMessages(messages, 8);
}

function contextSources(conversation: ChannelContext, thread: DraftThread): SourceMessage[] {
  return conversation.messages.map((message) => ({ ...message, label: conversation.label, thread }));
}

async function attachedHistorySources(userId: string, attached: PersonalAgentOrigin, thread: DraftThread,
  readContext: ReadContext, ids: string[]): Promise<(SourceMessage | undefined)[]> {
  const found = await readContext(userId, { ...attached, messageId: undefined }, ids);
  const sources = new Map(contextSources(found, thread).map((source) => [source.id, source]));
  return ids.map((id) => sources.get(id));
}

async function answerPersonalQuestion(job: PersonalAgentJob, store: PersonalAgentStore, chat: ChatStore,
  secret: string, origin: string, provider: BuiltInAgentProvider, readContext: ReadContext, signal: AbortSignal) {
  const pending = await store.approvalForJob(job);
  const previous = pending && await readAgentCheckpoint<PersonalApprovalContext>(secret, job.id, pending.checkpoint);
  const originals = new Map<string, SourceMessage>(previous?.context.sources.map((source) => [source.id, source]));
  const historySources = new Map<string, SourceMessage>(previous?.context.historySources?.map((source) => [source.id, source]));
  let historyCitationCount = previous?.context.historyCitationCount ?? 0;
  const destination = job.origin;
  const attachedThread = destination?.surface === "chat" && destination.threadId
    ? { channelId: destination.channelId, threadId: destination.threadId } : undefined;
  const attached = attachedThread ? destination : undefined;
  const scheduled = job.scheduled;
  const canWriteDraft = (!destination || Boolean(attached)) && !scheduled;
  const replyThread = attached?.kind === "local" ? attachedThread
    : !destination && canWriteDraft ? await draftReplyThread(job, chat, origin) : undefined;
  const contextOrigin = destination ?? (replyThread && { kind: "local" as const, ...replyThread });
  const until = job.scheduledUntil && new Date(job.scheduledUntil);
  const messageWindow = until ? { until, since: new Date(Math.max(until.getTime() - 7 * 86_400_000,
    job.scheduledSince ? Date.parse(job.scheduledSince) : until.getTime() - 86_400_000)) } : undefined;
  const channelContext = contextOrigin && (previous ? previous.context.conversation : await readContext(job.userId, contextOrigin).catch((error: unknown) => {
    if (destination) throw error;
    return unavailableDraftThread(error);
  }));
  if (destination && !channelContext) throw new BuiltInAgentRuntimeError(sourceUnavailable, false);
  const channelSourceIds = channelContext?.messages.map(({ id }) => id);
  const readSources: HistorySourceReader = attached && attachedThread
    ? (ids) => attachedHistorySources(job.userId, attached, attachedThread, readContext, ids)
    : (ids) => Promise.all(ids.map((id) => chat.readPersonalAgentSource(job.userId, id)));
  const authorize = async () => {
    signal.throwIfAborted();
    if (!await store.mayRun(job)) throw new BuiltInAgentRuntimeError("Your agent no longer has access to this request.", false);
    if (job.taskChannelId) await chat.checkPersonalTaskChannel(job.userId, job.taskChannelId);
    const contexts = [...new Map([...historySources, ...originals]).values()];
    if (contextOrigin && channelContext) {
      const snapshots = attached ? [...channelContext.messages, ...contexts] : channelContext.messages;
      const ids = attached ? [...new Set(snapshots.map(({ id }) => id))] : channelSourceIds;
      const current = await readContext(job.userId, contextOrigin, ids);
      const currentById = new Map(current.messages.map((message) => [message.id, message]));
      if (current.label !== channelContext.label
        || snapshots.some((message) => {
          const entry = currentById.get(message.id);
          return !entry || !sameMessage(message, entry);
        })) {
        throw new BuiltInAgentRuntimeError(sourceUnavailable, true);
      }
    }
    if (!attached && contexts.length) {
      const current = await readSources(contexts.map(({ id }) => id));
      if (contexts.some((message, index) => {
        const entry = current[index];
        return !entry || !sameMessage(message, entry);
      })) {
        throw new BuiltInAgentRuntimeError(sourceUnavailable, true);
      }
    }
  };
  function sourceContext(entry: SourceMessage) {
    const { id, author, body, createdAt, label, thread } = entry;
    return { source: [...originals.keys()].indexOf(id) + 1, author, body, createdAt, label,
      ...(canWriteDraft && attached?.kind !== "shared" && thread && { thread }) };
  }
  const search = destination ? undefined : async (query: string) => {
    const { results } = await chat.searchMessages(job.userId, query, job.taskChannelId, messageWindow);
    const matches = [];
    for (const { messageId } of results.slice(0, 5)) {
      let entry = originals.get(messageId);
      if (!entry && originals.size < maxSearchSources + historyCitationCount) {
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
  const previousMessages = !previous && canWriteDraft
    ? await personalHistory(job, store, readSources, grantRevisions, originals, historySources) : undefined;
  if (previousMessages) historyCitationCount = originals.size;
  if (attachedThread && channelContext && !previous) {
    for (const source of contextSources(channelContext, attachedThread)) originals.set(source.id, source);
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
  let writingDraft = previous?.context.writingDraft;
  let writingDraftStartsNew = previous?.context.writingDraftStartsNew;
  const threadMessages = channelContext?.messages.map(({ id, author, body, createdAt }) => ({
    author, body, createdAt,
    ...(attached && { source: [...originals.keys()].indexOf(id) + 1, ...(id === attached.messageId && { selected: true }) }),
  }));
  const previousSources = [...originals.values()]
    .filter(({ id }) => !attached || !channelSourceIds?.includes(id)).map(sourceContext);
  let response: string;
  try {
    response = await runPersonalAgentModel({
      provider, authorize: authorizeModel, signal, search, scheduled: Boolean(scheduled), connectors,
      ...(canWriteDraft && { writeDraft: async ({ thread, ...draft }: PersonalAgentWritingDraftContent, startsNew?: boolean) => {
        // Buttons can target a thread supplied by the requester or one grounded in an authorized search result.
        const targets = attached ? [] : [...originals.values()].map((source) => source.thread);
        if (channelContext && replyThread) targets.push(replyThread);
        const validThread = thread && targets.some((target) => sameThread(thread, target))
          ? await readContext(job.userId, { kind: "local", ...thread, surface: attached?.surface }, [])
            .then(() => thread).catch(unavailableDraftThread) : undefined;
        writingDraft = { ...draft, ...(validThread && { thread: validThread }) };
        writingDraftStartsNew = startsNew;
      } }),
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
        ...(destination && channelContext ? { conversation: channelContext.label, messages: threadMessages,
          ...(attached && { previousMessages, previousSources }) }
          : messageWindow ? { scheduledTask: scheduled?.name, lookBackSince: messageWindow.since.toISOString(),
            lookBackUntil: messageWindow.until.toISOString(), recentMessages: recent.map(sourceContext) }
            : { previousMessages, previousSources }),
        ...(job.writingDraft && { writingDraft: { title: job.writingDraft.title, text: job.writingDraft.text } }),
        ...(replyThread && channelContext && { replyThread, ...(!destination && { threadMessages }) }),
      }),
    });
  } catch (error) {
    if (error instanceof AgentToolApprovalRequired && !signal.aborted) {
      await authorizeModel();
      const grant = grantRevisions.find(({ url }) => url === error.action.serverUrl);
      if (grant) {
        const checkpoint = await sealAgentCheckpoint<PersonalApprovalContext>(secret, job.id, error.state,
          { conversation: channelContext, sources: [...originals.values()], historySources: [...historySources.values()], historyCitationCount,
            grants: grantRevisions, writingDraft, writingDraftStartsNew });
        if (await store.pauseForApproval(job, { action: error.action, checkpoint, grant })) return;
      }
    }
    throw error;
  }
  await authorizeModel();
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
    ...(canWriteDraft && { exchangeContext: {
      messageIds: [...new Set([...historySources.keys(), ...originals.keys(), ...(channelSourceIds ?? [])])], connectorGrants: grantRevisions,
    } }),
    ...(writingDraft && { writingDraft, writingDraftStartsNew }),
  };
}

export async function runPersonalAgentWorker(store: PersonalAgentStore, chat: ChatStore, secret: string, origin: string,
  readProvider: ReadPersonalAgentProvider, readContext: ReadContext, shutdown: AbortSignal, onError: () => void) {
  let nextSweep = 0;
  let available = false;
  while (!shutdown.aborted) {
    try {
      if (Date.now() >= nextSweep) {
        nextSweep = Date.now() + 5_000;
        available = Boolean(await readProvider());
        if (available) await store.enqueueDueTasks(nextTaskRun);
      }
      const job = available ? await store.claim() : undefined;
      if (job) {
        const stopped = new AbortController();
        const stopMonitor = new AbortController();
        const signal = AbortSignal.any([shutdown, stopped.signal]);
        const monitor = monitorAgentRun(() => store.mayRun(job), AbortSignal.any([signal, stopMonitor.signal]), stopped);
        let result: Awaited<ReturnType<typeof answerPersonalQuestion>> | { error: string; retryable: boolean };
        try {
          const provider = await requirePersonalAgentProvider(readProvider);
          result = await answerPersonalQuestion(job, store, chat, secret, origin, provider, readContext, signal);
        } catch (error) {
          result = error instanceof BuiltInAgentRuntimeError ? { error: error.message, retryable: error.retryable }
            : error instanceof RequestError ? { error: error.message, retryable: false }
              : { error: "The agent could not complete this request.", retryable: true };
        } finally {
          stopMonitor.abort();
          await monitor;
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
