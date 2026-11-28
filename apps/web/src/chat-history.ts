import type { ChatHistory, ChatHistoryChanges, ChatMessage, ChatMessagePage, ChatThreadSummary } from "@eldstad/protocol";
import type { ConversationHistoryTarget } from "./api";

export type HistoryDirection = "before" | "after";

export function findHistoryTarget(history: ChatHistory, { kind, id }: ConversationHistoryTarget): ChatMessage | undefined {
  const matches = (message: ChatMessage) => kind === "handoffs" ? message.handoff?.id === id : message.id === id;
  return history.page.messages.find(matches) ?? (history.thread &&
    (matches(history.thread.root) ? history.thread.root : history.thread.page.messages.find(matches)));
}

export function mergeHistoryPage(page: ChatMessagePage, next: ChatMessagePage, direction: HistoryDirection): ChatMessagePage {
  const messages = new Map(page.messages.map((message) => [message.id, message]));
  for (const message of next.messages) messages.set(message.id, message);
  return { ...page, [direction]: next[direction], messages: [...messages.values()].sort((a, b) => a.sequence - b.sequence) };
}

export function localHistoryChanges(history: ChatHistory, changes: Exclude<ChatHistoryChanges, { reset: true }>): ChatHistory {
  const { messages, created, removed, threads, reset: _reset, ...metadata } = changes;
  const upserts = new Map(messages.map((message) => [message.id, message]));
  const createdIds = new Set(created);
  const removedIds = new Set(removed);

  function applyToPage(page: ChatMessagePage, threadId: string | null): ChatMessagePage {
    const result = new Map(page.messages.filter(({ id }) => !removedIds.has(id)).map((message) => [message.id, message]));
    for (const message of upserts.values()) {
      if (message.threadId === threadId && !removedIds.has(message.id) &&
        (result.has(message.id) || (page.after === undefined && createdIds.has(message.id)))) result.set(message.id, message);
    }
    return { ...page, messages: [...result.values()].sort((a, b) => a.sequence - b.sequence) };
  }

  const page = applyToPage(history.page, null);
  const summaries: Record<string, ChatThreadSummary> = {};
  for (const { id } of page.messages) {
    const summary = threads[id] ?? history.threads[id];
    if (summary) summaries[id] = summary;
  }
  const currentThread = history.thread;
  const thread = currentThread && !removedIds.has(currentThread.root.id) ? {
    ...currentThread,
    cursor: metadata.cursor,
    root: upserts.get(currentThread.root.id) ?? currentThread.root,
    page: applyToPage(currentThread.page, currentThread.root.id),
    summary: threads[currentThread.root.id] ?? currentThread.summary,
  } : undefined;
  return { ...history, ...metadata, page, threads: summaries, thread };
}
