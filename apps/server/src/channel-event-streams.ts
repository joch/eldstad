import { RequestError } from "./request-error.js";

export function createChannelEventStreams(perMemberLimit = 8, instanceLimit = 64) {
  const active = new Set<AbortController>();
  const memberCounts = new Map<string, number>();
  let closing = false;

  return {
    reserve(memberId: string) {
      const memberCount = memberCounts.get(memberId) ?? 0;
      if (closing) throw new RequestError(503, "Live chat is shutting down.");
      if (memberCount >= perMemberLimit) {
        throw new RequestError(429, "Too many live chats are open for this account.");
      }
      if (active.size >= instanceLimit) {
        throw new RequestError(503, "Live chat is busy. Try again shortly.");
      }

      const controller = new AbortController();
      active.add(controller);
      memberCounts.set(memberId, memberCount + 1);
      return {
        controller,
        release() {
          if (!active.delete(controller)) return;
          const remaining = memberCounts.get(memberId)! - 1;
          if (remaining === 0) memberCounts.delete(memberId);
          else memberCounts.set(memberId, remaining);
        },
      };
    },
    close() {
      closing = true;
      for (const controller of active) controller.abort();
    },
  };
}
