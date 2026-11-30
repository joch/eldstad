import type { ChatWorkspaceUpdate } from "@eldstad/protocol";

export function workspaceReconnectJitter(random = Math.random) {
  return Math.floor(random() * 2_500);
}

export function createWorkspaceLive(random = Math.random) {
  const subscribers = new Set<(update: ChatWorkspaceUpdate) => void>();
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
    attach(source: EventSource) {
      current?.close();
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
      source.addEventListener("workspace-ready", ready);
      source.addEventListener("workspace", update);
      source.addEventListener("error", disconnect);
      return () => {
        source.removeEventListener("workspace-ready", ready);
        source.removeEventListener("workspace", update);
        source.removeEventListener("error", disconnect);
        if (current === source) {
          cancelReconciliation();
          synchronized = false;
          current = undefined;
        }
      };
    },
  };
}

export type WorkspaceLive = ReturnType<typeof createWorkspaceLive>;
