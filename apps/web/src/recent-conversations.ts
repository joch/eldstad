import { useEffect, useState } from "react";

const limit = 10;
const conversationKey = /^(channel|shared|person|group):[^:]{1,128}$/;

export function parseRecentConversations(value: string | null): string[] {
  if (!value) return [];
  try {
    const data: unknown = JSON.parse(value);
    if (!Array.isArray(data)) return [];
    return [...new Set(data.filter((key): key is string => typeof key === "string" && conversationKey.test(key)))].slice(0, limit);
  } catch {
    return [];
  }
}

export function rememberConversation(recent: string[], key: string): string[] {
  if (key === recent[0]) return recent;
  return [key, ...recent.filter((entry) => entry !== key)].slice(0, limit);
}

export function useRecentConversations(userId: string, currentKey: string | undefined): string[] {
  const storageKey = "eldstad.recent-conversations:" + userId;
  const [recent, setRecent] = useState(() => {
    try {
      return parseRecentConversations(window.localStorage.getItem(storageKey));
    } catch {
      return [];
    }
  });

  useEffect(() => {
    if (!currentKey) return;
    try {
      const saved = parseRecentConversations(window.localStorage.getItem(storageKey));
      const next = rememberConversation(saved, currentKey);
      if (next !== saved) window.localStorage.setItem(storageKey, JSON.stringify(next));
      setRecent(next);
    } catch {
      setRecent((previous) => rememberConversation(previous, currentKey));
    }
  }, [storageKey, currentKey]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === storageKey) setRecent(parseRecentConversations(event.newValue));
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);

  return recent;
}
