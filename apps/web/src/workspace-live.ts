import type { ChatTypingEvent, ChatWorkspaceUpdate } from "@eldstad/protocol";

export function workspaceReconnectJitter(random = Math.random) {
  return Math.floor(random() * 2_500);
}

export function createWorkspaceLive(random = Math.random) {
  const subscribers = new Set<(update: ChatWorkspaceUpdate) => void>();
  const typingSubscribers = new Set<(event?: ChatTypingEvent) => void>();
  let current: EventSource | undefined;
  let synchronized = false;
  let hasConnected = false;
  let interrupted = false;
  let reconciliationTimer: ReturnType<typeof setTimeout> | undefined;

  function publish(update: ChatWorkspaceUpdate) {
    for (const subscriber of subscribers) subscriber(update);
  }

  function reconcile() {
    publish({ directory: "full", activity: true });
  }

  function scheduleReconciliation() {
    if (reconciliationTimer !== undefined) return;
    reconciliationTimer = setTimeout(() => {
      reconciliationTimer = undefined;
      // A fallback read before the stream returns cannot cover the entire disconnect.
      if (synchronized) interrupted = false;
      reconcile();
    }, workspaceReconnectJitter(random));
  }

  function cancelReconciliation() {
    clearTimeout(reconciliationTimer);
    reconciliationTimer = undefined;
  }

  function markInterrupted() {
    interrupted = hasConnected;
    publishTyping();
  }

  function publishTyping(event?: ChatTypingEvent) {
    for (const subscriber of typingSubscribers) subscriber(event);
  }

  return {
    ready: () => synchronized,
    markInterrupted,
    reconciliationPending: () => reconciliationTimer !== undefined,
    staggerResume() {
      if (!interrupted) return false;
      scheduleReconciliation();
      return true;
    },
    subscribe(subscriber: (update: ChatWorkspaceUpdate) => void) {
      subscribers.add(subscriber);
      return () => { subscribers.delete(subscriber); };
    },
    subscribeTyping(subscriber: (event?: ChatTypingEvent) => void) {
      typingSubscribers.add(subscriber);
      return () => { typingSubscribers.delete(subscriber); };
    },
    attach(source: EventSource) {
      if (current) {
        current.close();
        publishTyping();
      }
      cancelReconciliation();
      current = source;
      synchronized = false;
      const disconnect = () => {
        if (current !== source) return;
        if (synchronized) cancelReconciliation();
        synchronized = false;
        markInterrupted();
      };
      const ready = () => {
        if (current !== source || synchronized) return;
        synchronized = true;
        hasConnected = true;
        if (interrupted) scheduleReconciliation();
        else reconcile();
      };
      const update = (event: MessageEvent<string>) => {
        if (current !== source || !synchronized) return;
        try {
          const state = JSON.parse(event.data) as ChatWorkspaceUpdate;
          publish(state);
        } catch {
          reconcile();
        }
      };
      const typing = (event: MessageEvent<string>) => {
        if (current !== source || !synchronized) return;
        let state: ChatTypingEvent;
        try { state = JSON.parse(event.data); } catch { return; }
        if (!state || typeof state.channelId !== "string" || (state.threadId !== null && typeof state.threadId !== "string")
          || typeof state.active !== "boolean" || !Number.isFinite(state.expiresAt)
          || typeof state.actor?.id !== "string" || typeof state.actor.name !== "string"
          || (state.actor.kind !== "person" && state.actor.kind !== "agent")) return;
        if (state.active && state.expiresAt <= Date.now()) return;
        publishTyping(state);
      };
      source.addEventListener("workspace-ready", ready);
      source.addEventListener("workspace", update);
      source.addEventListener("typing", typing);
      source.addEventListener("error", disconnect);
      return () => {
        source.removeEventListener("workspace-ready", ready);
        source.removeEventListener("workspace", update);
        source.removeEventListener("typing", typing);
        source.removeEventListener("error", disconnect);
        if (current === source) {
          cancelReconciliation();
          synchronized = false;
          current = undefined;
          publishTyping();
        }
      };
    },
  };
}

export type WorkspaceLive = ReturnType<typeof createWorkspaceLive>;
