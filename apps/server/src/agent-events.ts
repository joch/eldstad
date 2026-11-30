import { createHash } from "node:crypto";
import { z } from "zod";
import { RequestError, unavailable } from "./request-error.js";
import type { AgentPrincipal, ChatStore } from "./store.js";

const mentionInput = z.strictObject({ channelIds: z.array(z.uuid()).min(1).max(256).optional() });
const messageInput = z.strictObject({ channelId: z.uuid() });
const location = { channelId: z.uuid(), messageId: z.uuid(), threadId: z.uuid() };
const mentionPayload = z.strictObject({ ...location, requesterId: z.string(), channelCursor: z.string() });
const messagePayload = z.strictObject({ ...location, body: z.string(), authorId: z.string(),
  authorKind: z.enum(["person", "integration", "agent", "system"]), isThreadReply: z.boolean() });

export type AgentEventName = "agent.mentioned" | "message.created";
export type AgentEventOccurrence = {
  eventId: string;
  name: AgentEventName;
  timestamp: string;
  data: z.infer<typeof mentionPayload> | z.infer<typeof messagePayload>;
  cursor: string;
};

type Subscription = { name: "agent.mentioned"; channelIds?: string[] } | { name: "message.created"; channelId: string };
export type AgentEventWake = { channelId?: string; memberId?: string; agentId?: string; access?: boolean };

function maySubscribe(agent: AgentPrincipal, name: AgentEventName) {
  return agent.scopes.includes(name === "agent.mentioned" ? "mentions:read" : "channels:read");
}

const catalog = [
  { name: "agent.mentioned", description: "A person mentioned this agent. Omit channelIds to include all its granted channels.",
    delivery: ["push"], inputSchema: z.toJSONSchema(mentionInput), payloadSchema: z.toJSONSchema(mentionPayload) },
  { name: "message.created", description: "A new top-level post or thread reply in a granted channel.",
    delivery: ["push"], inputSchema: z.toJSONSchema(messageInput), payloadSchema: z.toJSONSchema(messagePayload) },
] as const;

function subscription(name: string, args: unknown): Subscription {
  if (name === "agent.mentioned") {
    const parsed = mentionInput.safeParse(args ?? {});
    if (parsed.success) {
      const channelIds = parsed.data.channelIds?.map((id) => id.toLowerCase()).sort();
      if (!channelIds || new Set(channelIds).size === channelIds.length) return { name, channelIds };
    }
    throw new RequestError(400, "Choose distinct channel IDs or include all granted channels.");
  }
  if (name === "message.created") {
    const parsed = messageInput.safeParse(args);
    if (parsed.success) return { name, channelId: parsed.data.channelId.toLowerCase() };
    throw new RequestError(400, "Choose a channel ID.");
  }
  throw unavailable();
}

function cursorPrefix(agentId: string, target: Subscription) {
  const channels = target.name === "message.created" ? target.channelId : target.channelIds?.join(",") ?? "*";
  const key = createHash("sha256").update(`${agentId}:${target.name}:${channels}`).digest("hex").slice(0, 24);
  return `e1.${key}.`;
}

function readCursor(prefix: string, cursor: string | null): string | null {
  if (cursor === null) return null;
  const sequence = cursor.slice(prefix.length);
  if (!cursor.startsWith(prefix) || !/^(0|[1-9]\d{0,18})$/.test(sequence) || BigInt(sequence) > 9_223_372_036_854_775_807n) {
    throw new RequestError(400, "Use a cursor from this event subscription.");
  }
  return sequence;
}

export function createAgentEvents(store: Pick<ChatStore, "readAgentMentionEvents" | "readAgentMessageEvents">,
  { instanceLimit = 128, perOwnerLimit = 8 } = {}) {
  const watchers = new Set<{ agent: AgentPrincipal; target: Subscription; wake(access: boolean): void; close(): void }>();
  const ownerCounts = new Map<string, number>();
  let closing = false;

  function requireAccess(agent: AgentPrincipal, name: AgentEventName) {
    if (!maySubscribe(agent, name)) throw new RequestError(403, "This agent credential cannot subscribe to this event.");
  }

  return {
    definitions(agent: AgentPrincipal) { return catalog.filter(({ name }) => maySubscribe(agent, name)); },
    async read(agent: AgentPrincipal, name: string, args: unknown, cursor: string | null, since?: Date) {
      const target = subscription(name, args);
      requireAccess(agent, target.name);
      const prefix = cursorPrefix(agent.id, target);
      const after = readCursor(prefix, cursor);
      const batch = target.name === "agent.mentioned"
        ? await store.readAgentMentionEvents(agent, target.channelIds, after, since)
        : await store.readAgentMessageEvents(agent, target.channelId, after, since);
      const events: AgentEventOccurrence[] = batch.rows.map((row) => {
        const location = { channelId: row.channel_id, messageId: row.message_id, threadId: row.thread_id ?? row.message_id };
        const data = "requester_id" in row ? {
          ...location, requesterId: row.requester_id,
          channelCursor: cursorPrefix(agent.id, { name: "message.created", channelId: row.channel_id }) + row.channel_sequence,
        } : { ...location, body: row.body, authorId: row.authorId, authorKind: row.authorKind, isThreadReply: row.thread_id !== null };
        return { eventId: row.id, name: target.name, timestamp: row.created_at.toISOString(), data, cursor: prefix + row.sequence };
      });
      return { events, startCursor: prefix + batch.start, cursor: prefix + batch.end, truncated: batch.truncated, hasMore: batch.hasMore };
    },
    watch(agent: AgentPrincipal, name: string, args: unknown) {
      const target = subscription(name, args);
      requireAccess(agent, target.name);
      const count = ownerCounts.get(agent.ownerId) ?? 0;
      if (closing) throw new RequestError(503, "Agent events are shutting down.");
      if (count >= perOwnerLimit) throw new RequestError(429, "Too many agent event streams are open for this account.");
      if (watchers.size >= instanceLimit) throw new RequestError(503, "Agent events are busy. Try again shortly.");

      const controller = new AbortController();
      let accessRevision = 0;
      let pending = false;
      let resume: (() => void) | undefined;
      const watcher = { agent, target, wake(access: boolean) {
        if (access) accessRevision++;
        if (resume) resume();
        else pending = true;
      }, close: () => controller.abort() };
      watchers.add(watcher);
      ownerCounts.set(agent.ownerId, count + 1);

      return {
        signal: controller.signal,
        get accessRevision() { return accessRevision; },
        waitForChange(timeoutMs: number, signal: AbortSignal): Promise<boolean> {
          if (signal.aborted) return Promise.resolve(false);
          if (pending) {
            pending = false;
            return Promise.resolve(true);
          }
          return new Promise((resolve) => {
            const finish = (changed: boolean) => {
              clearTimeout(timer);
              signal.removeEventListener("abort", stop);
              resume = undefined;
              resolve(changed);
            };
            const stop = () => finish(false);
            const timer = setTimeout(stop, timeoutMs);
            resume = () => finish(true);
            signal.addEventListener("abort", stop, { once: true });
          });
        },
        release() {
          if (!watchers.delete(watcher)) return;
          const remaining = ownerCounts.get(agent.ownerId)! - 1;
          if (remaining === 0) ownerCounts.delete(agent.ownerId);
          else ownerCounts.set(agent.ownerId, remaining);
          controller.abort();
        },
      };
    },
    wake(scope?: AgentEventWake) {
      for (const watch of watchers) {
        if (!scope) { watch.wake(false); continue; }
        const { agentId, memberId, channelId, access = false } = scope;
        if (agentId && watch.agent.id !== agentId) continue;
        if (memberId && (!access || watch.agent.ownerId !== memberId)) continue;
        if (channelId && watch.target.name === "message.created" && watch.target.channelId !== channelId) continue;
        if (channelId && watch.target.name === "agent.mentioned") {
          if (!agentId && !access) continue;
          if (watch.target.channelIds && !watch.target.channelIds.includes(channelId)) continue;
        }
        // A new mention already has its own targeted wake. The channel wake serves message watchers.
        if (agentId && !access && watch.target.name === "message.created") continue;
        watch.wake(access);
      }
    },
    close() {
      closing = true;
      for (const watcher of watchers) watcher.close();
    },
  };
}

export type AgentEvents = ReturnType<typeof createAgentEvents>;
