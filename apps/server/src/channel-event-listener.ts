import { setTimeout as wait } from "node:timers/promises";
import { Client, type Notification } from "pg";
import type { ChannelWake } from "./channel-event-streams.js";

const topic = "eldstad_channel_wake";
const queryTimeout = 5_000;

export function createChannelEventListener(connectionString: string, wake: (scope?: ChannelWake) => void, onError: () => void) {
  const shutdown = new AbortController();
  let listening = false;
  let worker: Promise<void> | undefined;

  function onNotification({ channel, payload }: Notification) {
    if (channel !== topic || !payload) return;
    let scope: ChannelWake;
    try {
      const { channelId, memberId, access } = JSON.parse(payload);
      scope = {
        channelId: typeof channelId === "string" ? channelId : undefined,
        memberId: typeof memberId === "string" ? memberId : undefined,
        access: access === true,
      };
    } catch {
      // The cursor is authoritative. Ignore malformed notifications.
      return;
    }
    if (scope.channelId || scope.memberId) wake(scope);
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
      await client.query(`listen ${topic}`);
      if (disconnected.signal.aborted) return;
      listening = true;
      // LISTEN only sees future commits. Catch active streams up after subscribing.
      wake();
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
