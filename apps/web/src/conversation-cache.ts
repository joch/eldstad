import type { ChatHistory, MessageLinkPreviewData } from "@eldstad/protocol";
import { latestHistoryWindow } from "./chat-history";

export type CachedHistory = Pick<ChatHistory, "cursor" | "page" | "threads"> & { workspaceId: string; profileVersion: string };
export type TimelinePosition = { anchorId: string; offset: number };
type EntryKind = "history" | "position" | "preview";
type CacheEntry = { key: (string | number)[]; kind: EntryKind; expiresAt: number; value: CachedHistory | TimelinePosition | MessageLinkPreviewData | null };

const capacity = { history: 12, position: 12, preview: 200 };
const historyTtl = 24 * 60 * 60_000;
const previewTtl = 30 * 60_000;
const emptyPreviewTtl = 30_000;
const stores = "conversations";
let database: Promise<IDBDatabase | undefined> | undefined;
let generation = 0;
let signOutChannel: BroadcastChannel | undefined;

function openCache() {
  return database ??= new Promise<IDBDatabase | undefined>((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(undefined);
    let blocked = false;
    const request = indexedDB.open("eldstad-conversation-cache", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(stores, { keyPath: "key" }).createIndex("retention", ["kind", "expiresAt"]);
    };
    request.onerror = () => resolve(undefined);
    request.onblocked = () => { blocked = true; resolve(undefined); };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      if (blocked) db.close();
      else resolve(db);
    };
  }).catch(() => undefined);
}

async function transaction<T>(mode: IDBTransactionMode, active: () => boolean,
  run: (store: IDBObjectStore, result: (value: T) => void) => void): Promise<T | undefined> {
  try {
    initializeSignOutChannel();
    const db = await openCache();
    if (!db || !active()) return;
    return await new Promise<T | undefined>((resolve) => {
      const tx = db.transaction(stores, mode);
      let result: T | undefined;
      tx.oncomplete = () => resolve(active() ? result : undefined);
      tx.onabort = () => resolve(undefined);
      run(tx.objectStore(stores), (value) => { result = value; });
    });
  } catch {
    // Storage can be disabled or evicted. Reads then use the normal API path.
  }
}

function prefixRange(...key: string[]) {
  // IndexedDB sorts array keys after strings and numbers.
  return IDBKeyRange.bound(key, [...key, []]);
}

function clearCache() {
  generation++;
  return transaction("readwrite", () => true, (store) => { store.clear(); });
}

function initializeSignOutChannel() {
  if (!signOutChannel && typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
    try {
      signOutChannel = new BroadcastChannel("eldstad-conversation-cache");
      signOutChannel.onmessage = () => { void clearCache(); };
    } catch { /* IndexedDB can still be available. */ }
  }
}

export function clearConversationCache() {
  initializeSignOutChannel();
  signOutChannel?.postMessage(null);
  return clearCache();
}

export function createConversationCache(userId: string) {
  const createdIn = generation;
  const active = () => generation === createdIn;

  async function get<T>(key: CacheEntry["key"]) {
    let timeout: number | undefined;
    const read = transaction<T>("readonly", active, (store, result) => {
      const request = store.get(key);
      request.onsuccess = () => {
        const entry = request.result as CacheEntry | undefined;
        if (entry && entry.expiresAt > Date.now()) result(entry.value as T);
      };
    });
    // A slow storage implementation should not hold up the normal channel open.
    try {
      return await Promise.race([read, new Promise<undefined>((resolve) => { timeout = window.setTimeout(resolve, 150); })]);
    } finally {
      clearTimeout(timeout);
    }
  }

  function save(key: CacheEntry["key"], kind: EntryKind, value: CacheEntry["value"], ttl: number) {
    void transaction("readwrite", active, (store) => {
      function put() {
        const now = Date.now();
        store.put({ key, kind, value, expiresAt: now + ttl } satisfies CacheEntry);
        const retention = store.index("retention");
        const request = retention.getAllKeys(IDBKeyRange.bound([kind, now + 1], [kind, Number.MAX_SAFE_INTEGER]));
        request.onsuccess = () => {
          const keys = request.result;
          for (const key of keys.slice(0, Math.max(0, keys.length - capacity[kind]))) store.delete(key);
        };
        const expired = retention.getAllKeys(IDBKeyRange.bound([kind, 0], [kind, now]));
        expired.onsuccess = () => {
          for (const key of expired.result) store.delete(key);
        };
      }

      if (kind === "position") {
        // A pending scroll save must not recreate records after channel access was removed.
        const history = store.getKey([userId, key[1], "history"]);
        history.onsuccess = () => { if (history.result) put(); };
      } else put();
    });
  }

  return {
    userId,
    getHistory: (channelId: string) => get<CachedHistory>([userId, channelId, "history"]),
    saveHistory(history: ChatHistory) {
      if (!active() || history.user.id !== userId || history.page.after !== undefined || history.profileVersion === undefined) return;
      const value = { workspaceId: history.workspace.id, cursor: history.cursor, profileVersion: history.profileVersion, ...latestHistoryWindow(history) };
      if (JSON.stringify(value).length <= 512_000) save([userId, history.channel.id, "history"], "history", value, historyTtl);
    },
    getPosition: (channelId: string) => get<TimelinePosition>([userId, channelId, "position"]),
    savePosition(channelId: string, position: TimelinePosition | undefined) {
      const key = [userId, channelId, "position"];
      if (position) save(key, "position", position, historyTtl);
      else void transaction("readwrite", active, (store) => { store.delete(key); });
    },
    getPreview: (channelId: string, messageId: string, revision: number) =>
      get<MessageLinkPreviewData | null>([userId, channelId, "preview", messageId, revision]),
    savePreview: (channelId: string, messageId: string, revision: number, preview: MessageLinkPreviewData | null) =>
      save([userId, channelId, "preview", messageId, revision], "preview", preview, preview ? previewTtl : emptyPreviewTtl),
    forgetChannel(channelId: string) {
      void transaction("readwrite", active, (store) => { store.delete(prefixRange(userId, channelId)); });
    },
    keepChannels(channelIds: ReadonlySet<string>) {
      void transaction("readwrite", active, (store) => {
        const request = store.getAllKeys(prefixRange(userId));
        request.onsuccess = () => {
          for (const key of request.result as CacheEntry["key"][]) {
            if (!channelIds.has(String(key[1]))) store.delete(key);
          }
        };
      });
    },
  };
}

export type ConversationCache = ReturnType<typeof createConversationCache>;
