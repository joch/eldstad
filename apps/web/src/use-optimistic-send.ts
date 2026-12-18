import { useEffect, useRef, useState } from "react";
import type { ChatHistory, ChatMessage, ChatUser, SendMessageInput } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { draftScope, parseSavedDraft, serializeSavedDraft } from "./composer-draft-storage";
import { delivered, pendingFor, sendQueue } from "./optimistic-send";
import type { OptimisticMessage } from "./optimistic-send";

const uncertain = "Could not confirm delivery. Retry to send safely.";

// Store attempts separately from the next draft. After a reload, never replay a POST without a click.
function restore(prefix: string, author: ChatUser) {
  const entries: OptimisticMessage[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const [id, channelId, parent, createdAt] = key.slice(prefix.length).split("/");
      const attempt = parseSavedDraft(localStorage.getItem(key), draftScope("local", channelId, parent))?.attempt;
      if (attempt && attempt.idempotencyKey === id && !attempt.attachmentIds && Number.isFinite(Date.parse(createdAt))) {
        entries.push({ channelId, attempt, author, createdAt, error: uncertain });
      }
    }
  } catch { /* Storage may be disabled. */ }
  return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function useOptimisticSend(user: ChatUser, snapshot: ChatHistory | undefined,
  refresh: () => void, onSignOut: () => void) {
  const prefix = `eldstad.outbox.v1:${encodeURIComponent(user.id)}:`;
  const [entries, setEntries] = useState(() => restore(prefix, user));
  const [enqueue] = useState(sendQueue);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function key({ attempt, channelId, createdAt }: OptimisticMessage) {
    return prefix + [attempt.idempotencyKey, channelId, attempt.threadId, createdAt].join("/");
  }

  function forget(entry: OptimisticMessage) {
    try { localStorage.removeItem(key(entry)); } catch { /* Memory only. */ }
  }

  useEffect(() => {
    function removed(event: StorageEvent) {
      if (event.newValue === null && event.key?.startsWith(prefix)) {
        setEntries(current => current.filter(entry => !entry.error || key(entry) !== event.key));
      }
    }
    window.addEventListener("storage", removed);
    return () => window.removeEventListener("storage", removed);
  }, [prefix]);

  function discard(entry: OptimisticMessage) {
    forget(entry);
    setEntries(current => current.filter(item => item.attempt !== entry.attempt));
  }

  useEffect(() => {
    if (!snapshot || !entries.length) return;
    for (const entry of entries) {
      if (entry.channelId !== snapshot.channel.id) continue;
      const parent = entry.attempt.threadId;
      const page = parent === null ? snapshot.page : snapshot.thread?.root.id === parent ? snapshot.thread.page : undefined;
      // The confirmed message may already be outside the loaded history window.
      if ((entry.confirmedSequence !== undefined && snapshot.cursor >= entry.confirmedSequence)
        || (page && delivered(entry, page.messages))) discard(entry);
    }
  }, [entries, snapshot]);

  function submit(entry: OptimisticMessage) {
    const { channelId, attempt } = entry;
    function update(change: Partial<OptimisticMessage>) {
      setEntries(current => current.map(item => item.attempt === attempt ? { ...item, ...change } : item));
    }
    if (entry.error) update({ error: undefined });
    else {
      try {
        localStorage.setItem(key(entry), serializeSavedDraft({ text: attempt.body, attempt })!);
      } catch { /* Keep sending when storage is disabled. */ }
      setEntries(current => [...current, entry]);
    }
    void enqueue(draftScope("local", channelId, attempt.threadId), async () => {
      if (!mounted.current) return;
      try {
        const { message } = await api.send(channelId, attempt, AbortSignal.timeout(30_000));
        forget(entry);
        if (!mounted.current) return;
        // Keep the row until the timeline catches up. The stream can also win this race.
        update({ confirmedId: message.id, confirmedSequence: message.sequence });
        refresh();
      } catch (error) {
        if (!mounted.current) return;
        if (error instanceof ApiError && error.status === 401) return onSignOut();
        update({ error: error instanceof ApiError && error.status < 500 && ![408, 429].includes(error.status)
          ? error.message : uncertain });
        refresh();
      }
    });
  }

  function start(channelId: string, attempt: SendMessageInput) {
    submit({ channelId, attempt, author: user, createdAt: new Date().toISOString() });
  }

  function timeline(channelId: string, parent: string | null, messages: ChatMessage[]) {
    return { optimistic: pendingFor(entries, channelId, parent, messages), onRetrySend: submit, onDiscardSend: discard };
  }

  return { start, timeline };
}
