import type { ChatWorkspaceUpdate } from "@eldstad/protocol";
import type { ChatStore } from "./store.js";

export interface WorkspaceWake {
  kind: "room" | "direct" | "directory" | "activity" | "moderation";
  memberId?: string;
  channelId?: string;
  workspaceId?: string;
  threadId?: string;
  messageId?: string;
  excludedMemberId?: string;
  afterSequence?: string;
  throughSequence?: string;
}

export function createWorkspaceEventUpdates(store: Pick<ChatStore, "workspaceRoomUpdates" | "workspaceUpdateMembers">,
  onlineMembers: () => string[], publish: (memberId: string, update: ChatWorkspaceUpdate) => void, onError: (error: unknown) => void) {
  const pending = new Map<string, WorkspaceWake>();
  const reset = { directory: "full", activity: true } as const;
  let running = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function reconcile() {
    for (const memberId of onlineMembers()) publish(memberId, reset);
  }

  function schedule() {
    if (closed || running || timer || pending.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, 75);
  }

  async function flush() {
    const members = onlineMembers();
    const scopes = [...pending.values()];
    pending.clear();
    if (members.length === 0) return;
    const online = new Set(members);
    const rooms = [];
    const targeted = [];
    for (const { kind, memberId, channelId, workspaceId, threadId, messageId, excludedMemberId, afterSequence, throughSequence } of scopes) {
      if (memberId && !online.has(memberId)) continue;
      if (channelId && (kind === "room" || kind === "direct")) rooms.push({ channelId, memberId, directOnly: kind === "direct" });
      else if (channelId || workspaceId) targeted.push({ channelId, workspaceId, threadId, messageId, memberId, excludedMemberId,
        afterSequence, throughSequence, directory: kind === "directory", moderation: kind === "moderation" });
      else if (memberId) publish(memberId, kind === "directory" ? reset : { activity: true });
    }
    running = true;
    try {
      const results = await Promise.allSettled([
        rooms.length ? store.workspaceRoomUpdates(rooms, members) : [],
        targeted.length ? store.workspaceUpdateMembers(targeted, members) : [],
      ]);
      if (closed) return;
      for (const result of results) {
        if (result.status === "rejected") {
          onError(result.reason);
          reconcile();
          break;
        }
        for (const { memberId, update } of result.value) publish(memberId, update);
      }
    } finally {
      running = false;
      schedule();
    }
  }

  return {
    wake(scope: WorkspaceWake) {
      if (closed) return;
      pending.set(JSON.stringify(scope), scope);
      schedule();
    },
    reconcile,
    close() {
      closed = true;
      clearTimeout(timer);
      pending.clear();
    },
  };
}
