import { setTimeout as wait } from "node:timers/promises";
import { Client, type Notification } from "pg";
import type { AgentEventWake } from "./agent-events.js";
import type { ChannelWake } from "./channel-event-streams.js";
import type { WorkspaceWake } from "./workspace-event-updates.js";

const topic = "eldstad_channel_wake";
const workspaceTopic = "eldstad_workspace_wake";
const queryTimeout = 5_000;

export function createChannelEventListener(connectionString: string, wake: (scope?: ChannelWake) => void,
  workspaceWake: (scope?: WorkspaceWake) => void, onError: () => void, agentWake: (scope?: AgentEventWake) => void) {
  const shutdown = new AbortController();
  let listening = false;
  let worker: Promise<void> | undefined;

  function onNotification({ channel, payload }: Notification) {
    if (!payload) return;
    try {
      const { channelId, memberId, agentId, workspaceId, threadId, messageId, excludedMemberId, afterSequence, throughSequence, access, kind } = JSON.parse(payload);
      const asId = (value: unknown) => typeof value === "string" ? value : undefined;
      const scope = { channelId: asId(channelId), memberId: asId(memberId) };
      if (channel === topic) {
        const targetAgent = asId(agentId);
        const change = { ...scope, access: access === true };
        if (targetAgent) agentWake({ ...change, agentId: targetAgent });
        else if (scope.channelId || scope.memberId) {
          wake(change);
          agentWake(change);
        }
      }
      if (channel === workspaceTopic && (scope.channelId || scope.memberId || typeof workspaceId === "string") &&
          ["room", "direct", "directory", "activity", "moderation"].includes(kind)) {
        workspaceWake({ ...scope, kind, workspaceId: asId(workspaceId), threadId: asId(threadId), messageId: asId(messageId),
          excludedMemberId: asId(excludedMemberId), afterSequence: asId(afterSequence), throughSequence: asId(throughSequence) });
      }
    } catch {
      // The cursor is authoritative. Ignore malformed notifications.
      return;
    }
  }

  async function listen() {
    // LISTEN belongs to this PostgreSQL session and cannot use a pooled query.
    const client = new Client({ connectionString, connectionTimeoutMillis: queryTimeout, query_timeout: queryTimeout });
    const disconnected = new AbortController();
    const onEnd = () => {
      listening = false;
      disconnected.abort();
    };
    client.on("notification", onNotification);
    client.once("end", onEnd);
    client.on("error", onEnd);
    shutdown.signal.addEventListener("abort", onEnd, { once: true });
    try {
      await client.connect();
      if (disconnected.signal.aborted) return;
      await client.query(`listen ${topic}; listen ${workspaceTopic}`);
      if (disconnected.signal.aborted) return;
      listening = true;
      // LISTEN only sees future commits. Catch active streams up after subscribing.
      wake();
      workspaceWake();
      agentWake();
      while (!disconnected.signal.aborted) {
        await wait(15_000, undefined, { signal: disconnected.signal }).catch(() => {});
        if (disconnected.signal.aborted) break;
        // Detect a half-open connection even on an idle database.
        await client.query("select 1");
      }
    } finally {
      listening = false;
      shutdown.signal.removeEventListener("abort", onEnd);
      await client.end();
    }
  }

  async function run() {
    while (!shutdown.signal.aborted) {
      try {
        await listen();
      } catch {
        // Failed to connect or subscribe. Retry on a fresh session.
      }
      if (shutdown.signal.aborted) return;
      onError();
      await wait(1_000, undefined, { signal: shutdown.signal }).catch(() => {});
    }
  }

  return {
    start() { worker ??= run(); },
    get listening() { return listening; },
    async close() {
      shutdown.abort();
      await worker;
    },
  };
}
