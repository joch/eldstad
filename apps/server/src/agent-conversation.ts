import { setTimeout as wait } from "node:timers/promises";
import type { ChatAuthor } from "@eldstad/protocol";

export type AgentConversationMessage = {
  author: { name: string; kind: NonNullable<ChatAuthor["kind"]>; guest?: true };
  createdAt: string;
  editedAt?: string;
  body: string;
};

export const agentHistoryMessageLimit = 2_000;
export const channelAgentHistoryLimit = 20;

export function recentAgentMessages(messages: readonly AgentConversationMessage[], limit: number): AgentConversationMessage[] {
  return messages.slice(-limit).map((message) => ({ ...message, body: message.body.slice(0, agentHistoryMessageLimit) }));
}

export function includeSelectedAgentMessage<T extends { id: string }>(recent: T[], selection: T | undefined, limit: number): T[] {
  if (!selection || recent.some(({ id }) => id === selection.id)) return recent;
  return [selection, ...recent.slice(Math.max(0, recent.length - limit + 1))];
}

export async function monitorAgentRun(isCurrent: () => Promise<boolean>, signal: AbortSignal, abort: AbortController) {
  try {
    while (!signal.aborted) {
      await wait(1_000, undefined, { signal });
      if (signal.aborted) return;
      if (!await isCurrent()) {
        abort.abort();
        return;
      }
    }
  } catch {
    if (!signal.aborted) abort.abort();
  }
}
