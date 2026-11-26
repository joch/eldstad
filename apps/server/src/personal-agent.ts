import { setTimeout as wait } from "node:timers/promises";
import { personalAgentQuestionLimit, type ChatUser, type PersonalAgentOrigin, type PersonalAgentResponse,
  type PersonalAgentRun } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AiProviderRegistry } from "./ai-providers.js";
import { BuiltInAgentRuntimeError, runPersonalAgentModel, type BuiltInAgentProvider } from "./built-in-agent-runtime.js";
import type { PersonalAgentJob, PersonalAgentStore } from "./personal-agent-store.js";
import { RequestError, type ChatStore } from "./store.js";

const uuid = z.uuid().transform((value) => value.toLowerCase());
const nameInput = z.strictObject({ name: z.string().trim().max(32).regex(/^[^\x00-\x1f\x7f]*$/) });
const askInput = z.strictObject({
  idempotencyKey: uuid,
  question: z.string().trim().min(1).max(personalAgentQuestionLimit).refine((text) => !text.includes("\u0000")),
  origin: z.strictObject({ kind: z.enum(["local", "shared"]), channelId: uuid, threadId: uuid.optional() }).optional(),
});
const route = "/api/personal-agent";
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

export function registerPersonalAgentRoutes(app: FastifyInstance, store: PersonalAgentStore,
  provider: BuiltInAgentProvider | undefined, readContext: ReadContext, requireUser: (request: FastifyRequest) => Promise<ChatUser>) {
  app.get(route, async (request): Promise<PersonalAgentResponse> => {
    const user = await requireUser(request);
    return { available: Boolean(provider), ...await store.get(user.id) };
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
}

function sameMessage(first: ChannelContext["messages"][number], second: ChannelContext["messages"][number]) {
  return first.href === second.href && first.author === second.author && first.body === second.body && first.createdAt === second.createdAt;
}

async function answerPersonalQuestion(job: PersonalAgentJob, store: PersonalAgentStore, chat: ChatStore,
  origin: string, provider: BuiltInAgentProvider, readContext: ReadContext, signal: AbortSignal) {
  const originals = new Map<string, SourceMessage>();
  const destination = job.origin;
  const channelContext = destination && await readContext(job.userId, destination);
  const channelSourceIds = channelContext?.messages.map(({ id }) => id);
  const authorize = async () => {
    signal.throwIfAborted();
    if (!await store.mayRun(job)) throw new BuiltInAgentRuntimeError("Your agent no longer has access to this request.", false);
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
  const search = destination ? undefined : async (query: string) => {
    const { results } = await chat.searchMessages(job.userId, query);
    const matches = [];
    for (const { messageId } of results.slice(0, 5)) {
      let entry = originals.get(messageId);
      if (!entry && originals.size < maxSearchSources) {
        entry = await chat.readPersonalAgentSource(job.userId, messageId);
        if (entry) originals.set(messageId, entry);
      }
      if (entry) {
        const { author, body, createdAt, label } = entry;
        matches.push({ source: [...originals.keys()].indexOf(messageId) + 1, author, body, createdAt, label });
      }
    }
    return { matches };
  };
  const response = await runPersonalAgentModel({
    provider, authorize, signal, search,
    input: JSON.stringify({ question: job.question, currentTime: new Date().toISOString(),
      ...(channelContext ? { conversation: channelContext.label,
        messages: channelContext.messages.map(({ author, body, createdAt }) => ({ author, body, createdAt })) }
        : { earlierQuestions: await store.previousQuestions(job) }),
    }),
  });
  const answer = response.replaceAll("\u0000", "").trim();
  if (!answer) throw new BuiltInAgentRuntimeError("The model returned no reply.", true);
  const sources: NonNullable<PersonalAgentRun["sources"]> = [];
  const cited = [...new Set([...answer.matchAll(/\[(\d{1,2})\]/g)].map((match) => Number(match[1])))].slice(0, 5);
  const entries = [...originals.values()];
  for (const number of cited) {
    const entry = entries[number - 1];
    if (entry) sources.push({ label: `[${number}] ${entry.label}`, href: new URL(entry.href, origin).href });
  }
  return { answer: destination ? answer.slice(0, personalAgentQuestionLimit) : answer, ...(sources.length && { sources }) };
}

export async function runPersonalAgentWorker(store: PersonalAgentStore, chat: ChatStore, origin: string,
  provider: BuiltInAgentProvider, readContext: ReadContext, shutdown: AbortSignal, onError: () => void) {
  while (!shutdown.aborted) {
    try {
      const job = await store.claim();
      if (job) {
        let result: { answer: string; sources?: PersonalAgentRun["sources"] } | { error: string };
        try {
          result = await answerPersonalQuestion(job, store, chat, origin, provider, readContext, shutdown);
        } catch (error) {
          result = { error: error instanceof BuiltInAgentRuntimeError || error instanceof RequestError
            ? error.message : "The agent could not complete this request." };
        }
        if (!shutdown.aborted) await store.finish(job, result);
        continue;
      }
    } catch {
      onError();
    }
    await wait(750, undefined, { signal: shutdown }).catch(() => {});
  }
}
