import { RequestError } from "./request-error.js";

export type ChannelWake = { channelId?: string; memberId?: string; access?: boolean };

export function createChannelEventStreams({ instanceLimit = 384, perMemberLimit = 8, legacyLimit = 64 } = {}) {
  const active = new Map<AbortController, ChannelWake & { wake: (access: boolean) => void }>();
  const memberCounts = new Map<string, number>();
  let closing = false;
  let legacyCount = 0;

  return {
    reserve(memberId: string, channelId?: string, batched = false) {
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
      let resume: (() => void) | undefined;
      active.set(controller, { channelId, memberId, wake(access) {
        if (access) accessRevision++;
        if (resume) resume();
        else pending = true;
      } });
      memberCounts.set(memberId, memberCount + 1);
      if (!batched) legacyCount++;
      return {
        controller,
        get accessRevision() { return accessRevision; },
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
          controller.abort();
          const remaining = memberCounts.get(memberId)! - 1;
          if (remaining === 0) memberCounts.delete(memberId);
          else memberCounts.set(memberId, remaining);
        },
      };
    },
    wake({ channelId, memberId, access = false }: ChannelWake = {}) {
      for (const stream of active.values()) {
        // A request without a channel ID follows the workspace's current default.
        if (channelId && stream.channelId && channelId !== stream.channelId) continue;
        if (memberId && memberId !== stream.memberId) continue;
        stream.wake(access);
      }
    },
    close() {
      closing = true;
      for (const controller of active.keys()) controller.abort();
    },
  };
}
