import type { ServerResponse } from "node:http";
import { RequestError } from "./request-error.js";

export type ChatReadLimiter = <Result>(response: ServerResponse, read: () => Promise<Result>) => Promise<Result | undefined>;

// A directory or history request uses at most one connection at a time. Limit this work
// before sign-in checks so messages and live updates can still use the shared pool.
export function createChatReadLimiter(maxConcurrent = 8, maxWaiting = 768): ChatReadLimiter {
  let active = 0;
  const waiting = new Set<() => void>();

  return async (response, read) => {
    if (response.destroyed) return;
    if (active < maxConcurrent) {
      active++;
    } else {
      if (waiting.size >= maxWaiting) throw new RequestError(503, "Chat is busy. Try again shortly.");
      const admitted = await new Promise<boolean>((resolve) => {
        const resume = () => {
          response.off("close", disconnect);
          resolve(true);
        };
        const disconnect = () => {
          waiting.delete(resume);
          resolve(false);
        };
        waiting.add(resume);
        response.once("close", disconnect);
      });
      if (!admitted) return;
    }

    try {
      if (!response.destroyed) return await read();
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else active--;
    }
  };
}
