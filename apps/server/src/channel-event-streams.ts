import type { ChatTypingEvent, ChatWorkspaceUpdate } from "@eldstad/protocol";
import { RequestError } from "./request-error.js";

export type ChannelWake = { channelId?: string; memberId?: string; access?: boolean };

type TypingFrame = { key: string; excludeMemberId?: string; expiresAt: number; frame: string };
const maxPendingTypingFrames = 16;

export function createChannelEventStreams({ instanceLimit = 384, perMemberLimit = 8, legacyLimit = 64 } = {}) {
  const active = new Map<AbortController, ChannelWake & { workspaceOnly: boolean; wake: (access: boolean) => void }>();
  const workspaceMembers = new Map<string, Set<(update: ChatWorkspaceUpdate) => void>>();
  const typingChannels = new Map<string, Set<(frame: TypingFrame) => void>>();
  const memberCounts = new Map<string, number>();
  let closing = false;
  let legacyCount = 0;

  return {
    reserve(memberId: string, channelId?: string, batched = false, workspace = false) {
      const memberCount = memberCounts.get(memberId) ?? 0;
      if (closing) throw new RequestError(503, "Live chat is shutting down.");
      if (memberCount >= perMemberLimit) {
        throw new RequestError(429, "Too many live chats are open for this account.");
      }
      if (active.size >= instanceLimit || (!batched && legacyCount >= legacyLimit)) {
        throw new RequestError(503, "Live chat is busy. Try again shortly.");
      }

      const controller = new AbortController();
      let accessRevision = 0;
      let pending = false;
      let channelChanged = false;
      let directory: ChatWorkspaceUpdate["directory"];
      let activity: true | undefined;
      const rooms = new Map<string, NonNullable<ChatWorkspaceUpdate["rooms"]>[number]>();
      const typing = new Map<string, TypingFrame>();
      let resume: (() => void) | undefined;
      function signalChange() {
        if (resume) resume();
        else pending = true;
      }
      function pushWorkspace(update: ChatWorkspaceUpdate) {
        if (directory !== "full") directory = update.directory ?? directory;
        activity ||= update.activity;
        // A full snapshot reconciles every room, including access and metadata changes.
        if (directory === "full") rooms.clear();
        else for (const room of update.rooms ?? []) {
          if ((rooms.get(room.id)?.cursor ?? -1) <= room.cursor) rooms.set(room.id, room);
        }
        signalChange();
      }
      function pushTyping(frame: TypingFrame) {
        if (frame.excludeMemberId === memberId || controller.signal.aborted) return;
        typing.delete(frame.key);
        if (typing.size >= maxPendingTypingFrames) typing.delete(typing.keys().next().value!);
        typing.set(frame.key, frame);
        signalChange();
      }
      active.set(controller, { channelId, memberId, workspaceOnly: workspace && !channelId, wake(access) {
        if (access) {
          accessRevision++;
          typing.clear();
        }
        channelChanged = true;
        signalChange();
      } });
      memberCounts.set(memberId, memberCount + 1);
      if (!batched) legacyCount++;
      if (workspace) {
        const subscriptions = workspaceMembers.get(memberId) ?? new Set();
        subscriptions.add(pushWorkspace);
        workspaceMembers.set(memberId, subscriptions);
      }
      if (workspace && channelId) {
        const subscriptions = typingChannels.get(channelId) ?? new Set();
        subscriptions.add(pushTyping);
        typingChannels.set(channelId, subscriptions);
      }
      return {
        controller,
        get accessRevision() { return accessRevision; },
        takeChannelChange() {
          const changed = channelChanged;
          channelChanged = false;
          return changed;
        },
        takeTypingFrames() {
          if (!typing.size) return "";
          const now = performance.now();
          const frames = [...typing.values()].filter(({ expiresAt }) => expiresAt > now).map(({ frame }) => frame).join("");
          typing.clear();
          return frames;
        },
        takeWorkspaceUpdate(): ChatWorkspaceUpdate | undefined {
          if (!directory && !activity && rooms.size === 0) return;
          const update = { directory, activity, ...(rooms.size > 0 && { rooms: [...rooms.values()] }) };
          directory = activity = undefined;
          rooms.clear();
          return update;
        },
        waitForChange(timeoutMs: number): Promise<boolean> {
          if (controller.signal.aborted) return Promise.resolve(false);
          if (pending) {
            pending = false;
            return Promise.resolve(true);
          }
          return new Promise((resolve) => {
            const finish = (changed: boolean) => {
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", stop);
              resume = undefined;
              resolve(changed);
            };
            const stop = () => finish(false);
            const timer = setTimeout(stop, timeoutMs);
            resume = () => finish(true);
            controller.signal.addEventListener("abort", stop, { once: true });
          });
        },
        release() {
          if (!active.delete(controller)) return;
          if (!batched) legacyCount--;
          const subscriptions = workspaceMembers.get(memberId);
          if (workspace && subscriptions?.delete(pushWorkspace) && subscriptions.size === 0) workspaceMembers.delete(memberId);
          const channelSubscriptions = channelId && typingChannels.get(channelId);
          if (channelId && channelSubscriptions && channelSubscriptions.delete(pushTyping) && channelSubscriptions.size === 0) {
            typingChannels.delete(channelId);
          }
          controller.abort();
          const remaining = memberCounts.get(memberId)! - 1;
          if (remaining === 0) memberCounts.delete(memberId);
          else memberCounts.set(memberId, remaining);
        },
      };
    },
    wake({ channelId, memberId, access = false }: ChannelWake = {}) {
      for (const stream of active.values()) {
        if (stream.workspaceOnly && (channelId || !access)) continue;
        // A request without a channel ID follows the workspace's current default.
        if (channelId && stream.channelId && channelId !== stream.channelId) continue;
        if (memberId && memberId !== stream.memberId) continue;
        stream.wake(access);
      }
    },
    workspaceMemberIds() { return [...workspaceMembers.keys()]; },
    publishWorkspace(memberId: string, update: ChatWorkspaceUpdate) {
      for (const push of workspaceMembers.get(memberId) ?? []) push(update);
    },
    publishTyping(event: ChatTypingEvent, expiresAt: number) {
      const subscriptions = typingChannels.get(event.channelId);
      if (!subscriptions?.size) return;
      const { actor, threadId } = event;
      const frame = {
        key: JSON.stringify([threadId, actor.kind, actor.id]),
        excludeMemberId: actor.kind === "person" ? actor.id : undefined,
        expiresAt,
        frame: `event: typing\ndata: ${JSON.stringify(event)}\n\n`,
      };
      for (const push of subscriptions) push(frame);
    },
    close() {
      closing = true;
      for (const controller of active.keys()) controller.abort();
    },
  };
}
