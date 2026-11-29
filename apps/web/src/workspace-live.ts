import type { ChatWorkspaceUpdate } from "@eldstad/protocol";

export function createWorkspaceLive() {
  const subscribers = new Set<(update: ChatWorkspaceUpdate) => void>();
  let current: EventSource | undefined;
  let synchronized = false;

  function publish(update: ChatWorkspaceUpdate) {
    for (const subscriber of subscribers) subscriber(update);
  }

  return {
    ready: () => synchronized,
    subscribe(subscriber: (update: ChatWorkspaceUpdate) => void) {
      subscribers.add(subscriber);
      return () => { subscribers.delete(subscriber); };
    },
    attach(source: EventSource) {
      current?.close();
      current = source;
      synchronized = false;
      const reset = () => {
        if (current === source) synchronized = false;
      };
      const ready = () => {
        if (current !== source) return;
        synchronized = true;
        publish({ directory: "full", activity: true });
      };
      const update = (event: MessageEvent<string>) => {
        if (current !== source || !synchronized) return;
        try {
          const state = JSON.parse(event.data) as ChatWorkspaceUpdate;
          publish(state);
        } catch {
          publish({ directory: "full", activity: true });
        }
      };
      source.addEventListener("workspace-ready", ready);
      source.addEventListener("workspace", update);
      source.addEventListener("error", reset);
      return () => {
        source.removeEventListener("workspace-ready", ready);
        source.removeEventListener("workspace", update);
        source.removeEventListener("error", reset);
        if (current === source) {
          reset();
          current = undefined;
        }
      };
    },
  };
}

export type WorkspaceLive = ReturnType<typeof createWorkspaceLive>;
