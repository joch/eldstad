import type { ChatChannelDelta, ChatHistory, ChatMessage, ChatMessagePage, ChatThreadSummary } from "@eldstad/protocol";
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

type HistoryChanges = Pick<ChatChannelDelta, "cursor" | "messages" | "created" | "removed" | "threads" | "readThrough">
  & Partial<Pick<ChatHistory, "user" | "workspace" | "channel" | "publicOrigin">>;

export function localHistoryChanges(history: ChatHistory, changes: HistoryChanges): ChatHistory {
  const { messages, created, removed, threads, cursor, user = history.user, workspace = history.workspace,
    channel = history.channel, publicOrigin = history.publicOrigin, readThrough = history.readThrough } = changes;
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
    cursor,
    root: upserts.get(currentThread.root.id) ?? currentThread.root,
    page: applyToPage(currentThread.page, currentThread.root.id),
    summary: threads[currentThread.root.id] ?? currentThread.summary,
  } : undefined;
  return { user, workspace, channel, publicOrigin, readThrough, cursor, page, threads: summaries, thread };
}

function validCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseChannelDelta(data: string, eventId: string): ChatChannelDelta | undefined {
  try {
    const delta = JSON.parse(data) as Partial<ChatChannelDelta> | null;
    if (delta && validCursor(delta.from) && validCursor(delta.cursor) && delta.from < delta.cursor && String(delta.cursor) === eventId &&
      Array.isArray(delta.messages) && delta.messages.every((message) => message && typeof message.id === "string" && validCursor(message.sequence)) &&
      Array.isArray(delta.created) && delta.created.every((id) => typeof id === "string") &&
      Array.isArray(delta.removed) && delta.removed.every((id) => typeof id === "string") &&
      delta.threads && typeof delta.threads === "object" && !Array.isArray(delta.threads) &&
      (delta.readThrough === undefined || validCursor(delta.readThrough))) return delta as ChatChannelDelta;
  } catch {
    // A malformed event is reconciled through the authorized HTTP endpoint.
  }
}

export function applyChannelDelta(history: ChatHistory, delta: ChatChannelDelta): ChatHistory | "stale" | "gap" {
  if (delta.cursor <= history.cursor) return "stale";
  if (delta.from > history.cursor) return "gap";
  if (delta.from === history.cursor) return localHistoryChanges(history, delta);
  // An HTTP read may already have advanced partway through this batch. Apply its current projections,
  // but only append messages created after our cursor so an old post does not re-enter a bounded window.
  const newer = new Set(delta.messages.filter(({ sequence }) => sequence > history.cursor).map(({ id }) => id));
  const created = delta.created.filter((id) => newer.has(id));
  return localHistoryChanges(history, { ...delta, created });
}
