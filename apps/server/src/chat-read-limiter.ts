import type { ServerResponse } from "node:http";
import { RequestError } from "./request-error.js";

type ChatReadPriority = "background" | "interactive";

export type ChatReadLimiter = <Result>(response: ServerResponse, read: () => Promise<Result>, priority?: ChatReadPriority) =>
  Promise<Result | undefined>;

// A directory or history request uses at most one connection at a time. Limit this work
// before sign-in checks so messages and live updates can still use the shared pool.
export function createChatReadLimiter(maxConcurrent = 8, maxWaiting = 768): ChatReadLimiter {
  let active = 0;
  const waiting = { background: new Set<() => void>(), interactive: new Set<() => void>() };
  let interactiveBypass = false;

  return async (response, read, priority = "background") => {
    if (response.destroyed) return;
    if (active < maxConcurrent) {
      active++;
    } else {
      if (waiting.background.size + waiting.interactive.size >= maxWaiting) {
        throw new RequestError(503, "Chat is busy. Try again shortly.");
      }
      const queue = waiting[priority];
      const admitted = await new Promise<boolean>((resolve) => {
        const resume = () => {
          response.off("close", disconnect);
          resolve(true);
        };
        const disconnect = () => {
          queue.delete(resume);
          resolve(false);
        };
        queue.add(resume);
        response.once("close", disconnect);
      });
      if (!admitted) return;
    }

    try {
      if (!response.destroyed) return await read();
    } finally {
      // Give a waiting history read the next slot, then let background work make progress.
      const prioritize = waiting.interactive.size > 0 && (!interactiveBypass || waiting.background.size === 0);
      const queue = prioritize ? waiting.interactive : waiting.background;
      interactiveBypass = prioritize && waiting.background.size > 0;
      const next = queue.values().next().value;
      if (next) {
        queue.delete(next);
        next();
      } else active--;
    }
  };
}
