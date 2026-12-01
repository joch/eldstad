import type { ChatTypingEvent, ChatTypingInput, ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { RequestError } from "./request-error.js";
import type { ChatStore } from "./store.js";

const typingLifetime = 6_000;
// Allow for a little variation in the arrival time of three-second refreshes.
const typingRefresh = 2_500;
const maxTypingScopes = 4_096;
const maxTypingSources = 8;
const maxTypingRequests = 4;

type TypingActor = ChatTypingEvent["actor"];
type TypingScope = { sources: Map<string, number>; shownUntil: number; lastPulse: number; lastQuickRestart: number };

function pruneSources({ sources }: TypingScope, now: number) {
  for (const [source, expiresAt] of sources) {
    if (expiresAt <= now) sources.delete(source);
  }
}

export function createChatTyping(publish: (event: ChatTypingEvent, expiresAt: number) => void, clock = () => performance.now()) {
  const scopes = new Map<string, TypingScope>();
  let nextSweep = 0;
  return (actor: TypingActor, channelId: string, threadId: string | null, active: boolean, sourceId = actor.id) => {
    const now = clock();
    if (now >= nextSweep) {
      for (const [key, scope] of scopes) {
        pruneSources(scope, now);
        if (!scope.sources.size && scope.lastPulse + typingLifetime <= now) scopes.delete(key);
      }
      nextSweep = now + typingLifetime;
    }

    const key = JSON.stringify([channelId, threadId, actor.kind, actor.id]);
    let scope = scopes.get(key);
    if (!scope) {
      if (!active || scopes.size >= maxTypingScopes) return;
      scope = { sources: new Map(), shownUntil: 0, lastPulse: -Infinity, lastQuickRestart: -Infinity };
      scopes.set(key, scope);
    }
    pruneSources(scope, now);

    const expiresAt = now + typingLifetime;
    if (active) {
      if (!scope.sources.has(sourceId) && scope.sources.size >= maxTypingSources) return;
      scope.sources.set(sourceId, expiresAt);
      if (now - scope.lastPulse < typingRefresh) {
        // One quick restart after a stop can bypass the refresh throttle.
        if (scope.shownUntil || now - scope.lastQuickRestart < typingRefresh) return;
        scope.lastQuickRestart = now;
      }
      scope.lastPulse = now;
      scope.shownUntil = expiresAt;
    } else {
      if (!scope.sources.delete(sourceId) || scope.sources.size || scope.shownUntil <= now) return;
      scope.shownUntil = 0;
    }
    publish({ channelId, threadId, actor, active, ttlMs: typingLifetime }, expiresAt);
  };
}

const uuid = { type: "string", format: "uuid" };
const typingBody = {
  type: "object", additionalProperties: false, required: ["channelId", "threadId", "sourceId", "active"],
  properties: { channelId: uuid, threadId: { anyOf: [uuid, { type: "null" }] }, sourceId: uuid, active: { type: "boolean" } },
};

export function registerChatTyping(app: FastifyInstance, store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>, emit: ReturnType<typeof createChatTyping>) {
  let inFlight = 0;
  app.post<{ Body: ChatTypingInput }>("/api/chat/typing", { schema: { body: typingBody }, bodyLimit: 512 }, async (request, reply) => {
    // Drop excess activity at ingress so it cannot queue ahead of chat reads and sends.
    if (inFlight >= maxTypingRequests) throw new RequestError(503, "Live typing is busy.");
    inFlight++;
    try {
      const { id, name } = await requireUser(request);
      const channelId = request.body.channelId.toLowerCase();
      const threadId = request.body.threadId?.toLowerCase() ?? null;
      await store.authorizePersonTyping(id, channelId, threadId);
      emit({ id, name, kind: "person" }, channelId, threadId, request.body.active, request.body.sourceId.toLowerCase());
      return reply.code(204).send();
    } finally {
      inFlight--;
    }
  });
}
