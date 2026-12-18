import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatChannelDelta, ChatChannelDirectory, ChatHistory, ChatMessage, ChatWorkspaceUpdate } from "@eldstad/protocol";
import { api, ApiError, channelEventsUrl, workspaceEventsUrl } from "./api";
import type { ConversationHistoryTarget } from "./api";
import { applyChannelDirectoryState, applyRoomUnread } from "./channel-directory";
import { applyChannelDelta, findHistoryTarget, localHistoryChanges, mergeHistoryPage, parseChannelDelta, reconcileCachedHistory, retainThreadWindow, reusableThreadRoot } from "./chat-history";
import type { HistoryDirection } from "./chat-history";
import type { ConversationCache, TimelinePosition } from "./conversation-cache";
import { nextPollDelay, startPeriodicPoll } from "./periodic-poll";
import type { WorkspaceLive } from "./workspace-live";

const liveReconciliationInterval = 60_000;
const pushRefreshDelay = 250;

export function useChannelDirectory(onSessionExpired: () => void, live: WorkspaceLive, cache: ConversationCache) {
  const [directory, setDirectory] = useState<ChatChannelDirectory>();
  const [failed, setFailed] = useState(false);
  const refreshRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let current: ChatChannelDirectory | undefined;
    let refreshing = false;
    let stateUnsupported = false;
    let metadataDue = 0;
    let lastMetadataRequest = 0;
    let lastRequest = 0;
    let lastResume = 0;
    let lastSucceeded = false;
    let pendingDirectory: ChatWorkspaceUpdate["directory"];
    let pushTimer: number | undefined;
    const pendingRooms = new Map<string, NonNullable<ChatWorkspaceUpdate["rooms"]>[number]>();
    const waiting: ((refreshed: boolean) => void)[] = [];
    const stateInterval = 5_000;
    const metadataInterval = 30_000;

    function publish(next?: ChatChannelDirectory) {
      current = next && applyRoomUnread(next, [...pendingRooms.values()]);
      setDirectory(current);
    }

    function fail(error: unknown) {
      if (signal.aborted) return;
      lastSucceeded = false;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else {
        if (error instanceof ApiError && error.status === 403) {
          cache.keepChannels(new Set());
          publish();
        }
        setFailed(true);
      }
    }

    async function drain(loadMetadata: boolean) {
      refreshing = true;
      if (!loadMetadata && current) {
        lastRequest = Date.now();
        try {
          const state = await api.channelDirectoryState(signal);
          if (!signal.aborted) {
            cache.keepChannels(new Set([...state.rooms, ...(state.directMessages ?? [])].map(({ id }) => id)));
            const update = applyChannelDirectoryState(current, state);
            publish(update.directory);
            if (update.structureChanged) loadMetadata = true;
            else {
              lastSucceeded = true;
              setFailed(false);
            }
          }
        } catch (error) {
          // A cached web bundle can outlive a server rollback.
          if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
            stateUnsupported = true;
            loadMetadata = true;
          } else fail(error);
        }
      }

      // A manual refresh requested in flight runs after that response and can
      // share the full read already needed for a membership change.
      while (!signal.aborted && (loadMetadata || waiting.length > 0)) {
        loadMetadata = false;
        const requests = waiting.splice(0);
        lastRequest = lastMetadataRequest = Date.now();
        let refreshed = false;
        try {
          const next = await api.listChannels(signal);
          if (!signal.aborted) {
            cache.keepChannels(new Set([...next.channels, ...(next.archivedChannels ?? []), ...(next.directMessages ?? [])].map(({ id }) => id)));
            publish(next);
            metadataDue = Date.now() + metadataInterval;
            lastSucceeded = true;
            setFailed(false);
            refreshed = true;
          }
        } catch (error) {
          metadataDue = 0;
          fail(error);
        }
        for (const resolve of requests) resolve(refreshed);
      }
      for (const resolve of waiting.splice(0)) resolve(false);
      refreshing = false;
      pendingRooms.clear();
      schedulePush();
    }

    function reload() {
      if (signal.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        waiting.push(resolve);
        if (!refreshing) void drain(true);
      });
    }

    function schedulePush() {
      if (signal.aborted || !pendingDirectory || refreshing || pushTimer !== undefined) return;
      pushTimer = window.setTimeout(() => {
        pushTimer = undefined;
        if (refreshing) return;
        const full = pendingDirectory === "full";
        pendingDirectory = undefined;
        void drain(full || !current || stateUnsupported);
      }, pushRefreshDelay);
    }

    const unsubscribe = live.subscribe(({ rooms, directory }) => {
      if (rooms?.length && current) {
        const previous = current;
        current = applyRoomUnread(previous, rooms);
        // Keep the cursor for reconciliation without rendering when the badge is unchanged.
        if (current !== previous && current.channels.some((channel, index) => channel.unread !== previous.channels[index].unread)) {
          setDirectory(current);
        }
      }
      if (refreshing) for (const room of rooms ?? []) {
        if ((pendingRooms.get(room.id)?.cursor ?? -1) <= room.cursor) pendingRooms.set(room.id, room);
      }
      if (pendingDirectory !== "full") pendingDirectory = directory ?? pendingDirectory;
      schedulePush();
    });

    const resume = () => {
      const now = Date.now();
      if (now - lastResume < 250) return;
      lastResume = now;
      if (!live.staggerResume()) void reload();
    };
    const resumeWhileVisible = () => { if (document.visibilityState === "visible") resume(); };
    const tickDelay = () => stateInterval * (0.9 + Math.random() * 0.2);
    const tick = () => {
      const now = Date.now();
      if (document.visibilityState === "visible" && !refreshing && !live.reconciliationPending()) {
        if (live.ready() && lastSucceeded) {
          if (now - lastMetadataRequest >= liveReconciliationInterval) void drain(true);
        } else if (now - lastRequest >= 1_000) {
          // Substitute the full snapshot for a nearby state poll.
          void drain(stateUnsupported || !current || metadataDue - now <= stateInterval / 2);
        }
      }
      timer = window.setTimeout(tick, tickDelay());
    };

    refreshRef.current = reload;
    let timer = window.setTimeout(tick, tickDelay());
    document.addEventListener("visibilitychange", resumeWhileVisible);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    void reload();
    return () => {
      controller.abort();
      unsubscribe();
      window.clearTimeout(timer);
      window.clearTimeout(pushTimer);
      document.removeEventListener("visibilitychange", resumeWhileVisible);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [onSessionExpired, live, cache]);

  return { directory, failed, refresh };
}

export function useActivity(open: boolean, onSessionExpired: () => void, live: WorkspaceLive) {
  const { data: summary, refresh: refreshSummary } = useVisibleQuery(api.activitySummary, onSessionExpired, 5_000, { stagger: true, live });
  const { data, failed, refresh: refreshFeed } = useVisibleQuery(api.activity, onSessionExpired, 30_000, { enabled: open, stagger: true, live });
  const unreadCount = summary?.unreadCount;
  const previousUnread = useRef<number>(undefined);

  useEffect(() => {
    const previous = previousUnread.current;
    previousUnread.current = unreadCount;
    if (open && !live.ready() && previous !== undefined && unreadCount !== undefined && unreadCount !== previous) void refreshFeed();
  }, [open, unreadCount, refreshFeed, live]);

  const refresh = useCallback(() => {
    void refreshSummary();
    void refreshFeed();
  }, [refreshSummary, refreshFeed]);

  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = live.subscribe(({ activity }) => {
      if (!activity || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        refresh();
      }, pushRefreshDelay);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [live, refresh]);

  return { data, summary, failed, refresh, refreshFeed };
}

export function useSavedMessages(onSessionExpired: () => void) {
  return useVisibleQuery(api.savedMessages, onSessionExpired, 15_000);
}

export function useVisibleQuery<Result>(load: (signal: AbortSignal) => Promise<Result>, onSessionExpired: () => void,
  refreshInterval = 5_000, { enabled = true, stagger = false, live }: { enabled?: boolean; stagger?: boolean; live?: WorkspaceLive } = {}) {
  const [data, setData] = useState<Result>();
  const [failed, setFailed] = useState(false);
  const refreshRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    if (!enabled) {
      refreshRef.current = () => Promise.resolve(false);
      setData(undefined);
      setFailed(false);
      return;
    }
    const controller = new AbortController();
    let refreshing = false;
    let lastRequest = 0;
    let lastSucceeded = false;
    const waiting: ((refreshed: boolean) => void)[] = [];

    async function drain() {
      refreshing = true;
      while (waiting.length) {
        const requests = waiting.splice(0);
        let refreshed = false;
        if (!controller.signal.aborted) {
          lastRequest = Date.now();
          try {
            const next = await load(controller.signal);
            if (!controller.signal.aborted) {
              setData(next);
              setFailed(false);
              refreshed = true;
            }
          } catch (error) {
            if (!controller.signal.aborted) {
              if (error instanceof ApiError && error.status === 401) onSessionExpired();
              else {
                if (error instanceof ApiError && error.status === 403) setData(undefined);
                setFailed(true);
              }
            }
          }
        }
        lastSucceeded = refreshed;
        for (const resolve of requests) resolve(refreshed);
      }
      refreshing = false;
    }

    function reload() {
      if (controller.signal.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        waiting.push(resolve);
        if (!refreshing) void drain();
      });
    }

    const refreshWhileVisible = () => {
      if (document.visibilityState === "visible" && (!stagger || (!refreshing && Date.now() - lastRequest >= 250))) void reload();
    };
    const resumeWhileVisible = () => {
      if (document.visibilityState === "visible" && !live?.staggerResume()) refreshWhileVisible();
    };
    const refreshOnResume = stagger ? resumeWhileVisible : reload;
    const tickDelay = () => stagger ? refreshInterval * (1 + Math.random() * 0.2) : nextPollDelay(refreshInterval);
    const reconcile = () => {
      if (!live?.reconciliationPending() && (!live?.ready() || !lastSucceeded || Date.now() - lastRequest >= liveReconciliationInterval)) {
        refreshWhileVisible();
      }
    };
    refreshRef.current = reload;
    const stopPoll = startPeriodicPoll(stagger ? reconcile : refreshWhileVisible, tickDelay);
    document.addEventListener("visibilitychange", resumeWhileVisible);
    window.addEventListener("focus", refreshOnResume);
    window.addEventListener("online", refreshOnResume);
    void reload();
    return () => {
      controller.abort();
      stopPoll();
      document.removeEventListener("visibilitychange", resumeWhileVisible);
      window.removeEventListener("focus", refreshOnResume);
      window.removeEventListener("online", refreshOnResume);
    };
  }, [load, onSessionExpired, refreshInterval, enabled, stagger, live]);

  return { data: enabled ? data : undefined, failed: enabled && failed, refresh };
}

type HistoryScope = "channel" | "thread";
type HistoryDestination = HistoryDirection | "latest";
type TargetStatus = "loading" | "ready" | "unavailable" | "offline";
type Paging = { scope: HistoryScope; direction: HistoryDestination; status: "loading" | "error" };
type ChannelState = {
  channelId: string;
  status: "connecting" | "online" | "offline" | "unavailable";
  snapshot?: ChatHistory;
  position?: TimelinePosition;
  targetKey?: string;
  targetStatus?: TargetStatus;
  targetMessage?: ChatMessage;
  paging?: Paging;
};

function isUnavailable(error: unknown) {
  return error instanceof ApiError && [403, 404].includes(error.status);
}

export function useChatData(channelId: string | undefined, target: ConversationHistoryTarget | undefined, targetVisit: object | undefined,
  onSessionExpired: () => void, onUnavailable: () => void, live: WorkspaceLive, cache: ConversationCache) {
  const [state, setState] = useState<ChannelState>();
  const controls = useRef<{
    select: (target?: ConversationHistoryTarget) => void;
    refresh: (reload?: boolean) => void;
    loadPage: (scope: HistoryScope, direction: HistoryDestination) => Promise<boolean>;
    hasLiveDeltas: () => boolean;
    supportsTyping: () => boolean;
  }>(undefined);
  const refresh = useCallback(() => controls.current?.refresh(), []);
  const reload = useCallback(() => controls.current?.refresh(true), []);
  const loadPage = useCallback((scope: HistoryScope, direction: HistoryDestination) =>
    controls.current?.loadPage(scope, direction) ?? Promise.resolve(false), []);
  const hasLiveDeltas = useCallback(() => controls.current?.hasLiveDeltas() ?? false, []);
  const supportsTyping = useCallback(() => controls.current?.supportsTyping() ?? false, []);
  const targetKind = target?.kind;
  const targetId = target?.id;
  const targetKey = targetKind && targetId ? `${targetKind}:${targetId}` : undefined;
  const accountOnly = !channelId || (state?.channelId === channelId && state.status === "unavailable");

  useEffect(() => {
    window.addEventListener("offline", live.markInterrupted);
    return () => window.removeEventListener("offline", live.markInterrupted);
  }, [live]);

  useEffect(() => {
    if (!accountOnly) return;
    let timer: number | undefined;
    let dispose: (() => void) | undefined;
    let retryDelay = 5_000;
    function connect() {
      const source = new EventSource(workspaceEventsUrl());
      const detach = live.attach(source);
      source.addEventListener("workspace-ready", () => { retryDelay = 5_000; });
      dispose = () => {
        detach();
        source.close();
      };
      source.onerror = () => {
        if (source.readyState !== EventSource.CLOSED) return;
        dispose?.();
        // Rollbacks and transient capacity responses both close the EventSource.
        timer = window.setTimeout(connect, retryDelay * (1 + Math.random() * 0.2));
        retryDelay = Math.min(60_000, retryDelay * 2);
      };
    }
    connect();
    return () => {
      window.clearTimeout(timer);
      dispose?.();
    };
  }, [accountOnly, live]);

  useLayoutEffect(() => {
    if (!channelId) return;
    const selected = channelId;
    const controller = new AbortController();
    let connection: EventSource | undefined;
    let detachWorkspace: (() => void) | undefined;
    let legacyStream = false;
    let reconnectTimer: number | undefined;
    let negotiationTimer: number | undefined;
    let upgradeTimer: number | undefined;
    let deltaReady = false;
    let typingReady = false;
    let refreshQueued = false;
    let reloadQueued = false;
    let current: ChannelState = { channelId: selected, status: "connecting" };
    let desiredTarget: ConversationHistoryTarget | undefined;
    let targetRevision = 0;
    let historicalRoots = false;
    let cachedCursor: number | undefined;
    let lastCacheWrite = 0;
    let needsReconciliation = false;
    let pending: Promise<unknown> = Promise.resolve();

    setState(current);

    function update(changes: Partial<ChannelState>) {
      if (controller.signal.aborted) return;
      current = { ...current, ...changes };
      setState(current);
    }

    // Serializing reads keeps page responses from overwriting more recent edits or deletes.
    function queue(operation: () => Promise<boolean>) {
      const next = pending.then(() => controller.signal.aborted ? false : operation());
      pending = next.catch(() => {});
      return next;
    }

    function publish(snapshot: ChatHistory, fromHistory = false) {
      if (controller.signal.aborted) return;
      if (snapshot.channel.id !== selected) throw new Error("The response loaded another channel.");
      const now = Date.now();
      if (!historicalRoots && (fromHistory || (snapshot.cursor !== cachedCursor && now - lastCacheWrite >= 5_000))) {
        cache.saveHistory(snapshot);
        cachedCursor = snapshot.cursor;
        lastCacheWrite = now;
      }
      update({ snapshot, status: connection?.readyState === EventSource.OPEN ? "online" :
        current.status === "offline" ? "offline" : "connecting" });
      if (!connection) connect(snapshot.cursor);
    }

    function publishIncremental(snapshot: ChatHistory, { messages, removed }: Pick<ChatChannelDelta, "messages" | "removed">) {
      publish(retainThreadWindow(snapshot, current.targetStatus === "ready"));
      const targetMessage = current.targetMessage;
      if (!targetMessage) return;
      if (removed.includes(targetMessage.id)) update({ targetStatus: "unavailable", targetMessage: undefined });
      else {
        const updated = messages.find(({ id }) => id === targetMessage.id);
        if (updated) update({ targetMessage: updated });
      }
    }

    function handleChannelError(error: unknown) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        cancelReconnect();
        onSessionExpired();
      } else if (isUnavailable(error)) {
        const notify = current.status !== "unavailable";
        cache.forgetChannel(selected);
        cachedCursor = undefined;
        lastCacheWrite = 0;
        cancelReconnect();
        cancelNegotiation();
        closeConnection();
        update({ snapshot: undefined, targetMessage: undefined, status: "unavailable" });
        if (notify) onUnavailable();
      } else update({ status: "offline" });
    }

    function closeConnection() {
      window.clearTimeout(upgradeTimer);
      detachWorkspace?.();
      detachWorkspace = undefined;
      connection?.close();
      connection = undefined;
    }

    async function historyFromCache() {
      const cached = await cache.getHistory(selected);
      if (!cached || controller.signal.aborted) return;
      // The authorized changes read verifies current access and applies edits and deletes before display.
      const changes = await api.chatChanges(selected, cached.cursor, controller.signal);
      return reconcileCachedHistory(cached, changes, selected, cache.userId);
    }

    async function historyForTarget(revision: number, replace: boolean) {
      if (revision !== targetRevision) return false;
      const input = desiredTarget;
      const previous = current.snapshot;
      if (previous && !input && !replace && !historicalRoots) {
        // Keep one live thread on close so returning to it needs no further round trip.
        if (previous.thread && !reusableThreadRoot(previous, liveDeltas())) {
          update({ snapshot: { ...previous, thread: undefined } });
        }
        return true;
      }

      try {
        const [cached, position] = !previous && !input && !replace
          ? await Promise.all([historyFromCache(), cache.getPosition(selected)]) : [];
        if (controller.signal.aborted || revision !== targetRevision) return false;
        const next = cached ?? await api.chatHistory(selected, controller.signal, input);
        if (controller.signal.aborted || revision !== targetRevision) return false;
        const message = input && findHistoryTarget(next, input);
        const root = next.thread?.root ?? message;
        const keepRoots = !replace && previous && root && previous.page.messages.some(({ id }) => id === root.id);
        if (keepRoots && previous) {
          const summary = next.threads[root.id];
          publish({ ...next, cursor: previous.cursor, profileVersion: previous.profileVersion,
            page: { ...previous.page, messages: previous.page.messages.map((item) => item.id === root.id ? root : item) },
            threads: { ...previous.threads, ...(summary && { [root.id]: summary }) },
          });
          if (next.cursor > previous.cursor) requestRefresh();
        } else {
          historicalRoots = Boolean(input);
          if (position) update({ position });
          publish(next, !cached);
        }
        update({ targetStatus: input ? message ? "ready" : "unavailable" : undefined, targetMessage: message });
        return true;
      } catch (error) {
        if (controller.signal.aborted || revision !== targetRevision) return false;
        if (input && isUnavailable(error)) {
          update({ targetStatus: "unavailable", targetMessage: undefined });
          // A missing anchor and lost channel access share an error response. Recheck the channel itself.
          try {
            const latest = await api.chatHistory(selected, controller.signal);
            if (controller.signal.aborted || revision !== targetRevision) return false;
            historicalRoots = false;
            publish(latest, true);
          } catch (channelError) {
            handleChannelError(channelError);
          }
        } else {
          if (input) update({ targetStatus: "offline" });
          handleChannelError(error);
        }
        return false;
      }
    }

    function requestRefresh(replace = false) {
      if (controller.signal.aborted) return;
      needsReconciliation = true;
      reloadQueued ||= replace;
      if (refreshQueued) return;
      refreshQueued = true;
      void queue(async () => {
        refreshQueued = false;
        const force = reloadQueued;
        reloadQueued = false;
        const snapshot = current.snapshot;
        const reloadHistory = async () => {
          const loaded = await historyForTarget(targetRevision, true);
          if (loaded && !refreshQueued) needsReconciliation = false;
          return loaded;
        };
        if (!snapshot || force || current.targetStatus === "offline") return reloadHistory();

        try {
          const changes = await api.chatChanges(selected, snapshot.cursor, controller.signal);
          if (controller.signal.aborted) return false;
          if (changes.reset || changes.profileVersion !== snapshot.profileVersion) return reloadHistory();
          publishIncremental(localHistoryChanges(snapshot, changes), changes);
          if (!refreshQueued) needsReconciliation = false;
          return true;
        } catch (error) {
          handleChannelError(error);
          return false;
        }
      });
    }

    function connect(cursor: number) {
      const source = new EventSource(legacyStream ? channelEventsUrl(selected, cursor) : workspaceEventsUrl(selected, cursor));
      connection = source;
      if (!legacyStream) detachWorkspace = live.attach(source);
      else upgradeTimer = window.setTimeout(() => {
        if (controller.signal.aborted || connection !== source || !current.snapshot) return;
        legacyStream = false;
        closeConnection();
        connect(current.snapshot.cursor);
      }, 30_000 + Math.random() * 10_000);
      deltaReady = false;
      typingReady = false;
      const isCurrent = () => !controller.signal.aborted && connection === source;
      function reconcile() {
        if (!isCurrent()) return;
        cancelNegotiation();
        requestRefresh();
      }
      source.addEventListener("change", reconcile);
      source.addEventListener("reset", reconcile);
      source.addEventListener("ready", (event) => {
        if (!isCurrent()) return;
        cancelNegotiation();
        deltaReady = true;
        try { typingReady = !legacyStream && JSON.parse((event as MessageEvent<string>).data)?.typing === true; }
        catch { typingReady = false; }
        if (needsReconciliation || current.targetStatus === "offline") requestRefresh();
      });
      source.addEventListener("delta", (event) => {
        if (!isCurrent()) return;
        const { data, lastEventId } = event as MessageEvent<string>;
        const delta = parseChannelDelta(data, lastEventId);
        if (!delta) {
          requestRefresh();
          return;
        }
        void queue(async () => {
          if (!isCurrent()) return false;
          const snapshot = current.snapshot;
          const next = snapshot ? applyChannelDelta(snapshot, delta) : "gap";
          if (next === "gap") requestRefresh();
          else if (next !== "stale") publishIncremental(next, delta);
          return true;
        });
      });
      source.onopen = () => {
        if (!isCurrent()) return;
        cancelNegotiation();
        deltaReady = false;
        typingReady = false;
        update({ status: "online" });
        // An older server opens the stream without a ready frame.
        negotiationTimer = window.setTimeout(reconcile, 1_000);
      };
      source.onerror = () => {
        if (!isCurrent()) return;
        cancelNegotiation();
        deltaReady = false;
        typingReady = false;
        update({ status: "offline" });
        if (source.readyState === EventSource.CLOSED) {
          legacyStream = true;
          // Check authorization and recover when automatic EventSource reconnect stops.
          if (reconnectTimer === undefined) reconnectTimer = window.setTimeout(retry, 5_000);
          requestRefresh();
        }
      };
    }

    function cancelNegotiation() {
      window.clearTimeout(negotiationTimer);
      negotiationTimer = undefined;
    }

    function cancelReconnect() {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }

    function retry(replace = false) {
      cancelReconnect();
      if (connection?.readyState === EventSource.CLOSED) {
        closeConnection();
      }
      requestRefresh(replace);
    }

    function select(next?: ConversationHistoryTarget) {
      desiredTarget = next;
      const revision = ++targetRevision;
      const root = next && reusableThreadRoot(current.snapshot, liveDeltas(), next);
      update({ targetKey: next && `${next.kind}:${next.id}`, targetStatus: root ? "ready" : next ? "loading" : undefined, targetMessage: root,
        paging: undefined, position: undefined });
      if (!root) void queue(() => historyForTarget(revision, false));
    }

    function loadPage(scope: HistoryScope, direction: HistoryDestination) {
      if (current.paging?.status === "loading") return Promise.resolve(false);
      const revision = targetRevision;
      update({ paging: { scope, direction, status: "loading" } });
      return queue(async () => {
        const snapshot = current.snapshot;
        const activeThread = snapshot?.thread;
        const page = scope === "channel" ? snapshot?.page : activeThread?.page;
        const edge = direction === "latest" ? undefined : page?.[direction];
        try {
          if (!snapshot || !page || revision !== targetRevision || (direction !== "latest" && edge === undefined)) return false;
          const input = edge === undefined ? undefined : direction === "before" ? { before: edge } : { after: edge };
          if (scope === "channel") {
            const next = await api.chatHistory(selected, controller.signal, input);
            if (controller.signal.aborted || revision !== targetRevision) return false;
            if (direction === "latest") historicalRoots = false;
            publish({ ...snapshot, page: direction === "latest" ? next.page : mergeHistoryPage(page, next.page, direction),
              threads: direction === "latest" ? next.threads : { ...snapshot.threads, ...next.threads } });
          } else if (activeThread) {
            const next = await api.chatThread(selected, activeThread.root.id, controller.signal, input);
            if (controller.signal.aborted || revision !== targetRevision) return false;
            publish({ ...snapshot, thread: { ...next,
              page: direction === "latest" ? next.page : mergeHistoryPage(page, next.page, direction) } });
          }
          return true;
        } catch (error) {
          if (controller.signal.aborted || revision !== targetRevision) return false;
          if (error instanceof ApiError && error.status === 401) handleChannelError(error);
          else {
            update({ paging: { scope, direction, status: "error" } });
            if (isUnavailable(error)) requestRefresh();
          }
          return false;
        } finally {
          if (revision === targetRevision && current.paging?.status === "loading") update({ paging: undefined });
        }
      });
    }

    const liveDeltas = () => deltaReady && !needsReconciliation && current.status === "online" && connection?.readyState === EventSource.OPEN;
    const canPublishTyping = () => typingReady && liveDeltas();
    const retryOnFocus = () => retry();
    const offline = () => update({ status: "offline" });
    controls.current = { select, refresh: retry, loadPage, hasLiveDeltas: liveDeltas, supportsTyping: canPublishTyping };
    window.addEventListener("online", retryOnFocus);
    window.addEventListener("focus", retryOnFocus);
    window.addEventListener("offline", offline);
    return () => {
      controller.abort();
      controls.current = undefined;
      cancelReconnect();
      cancelNegotiation();
      closeConnection();
      window.removeEventListener("online", retryOnFocus);
      window.removeEventListener("focus", retryOnFocus);
      window.removeEventListener("offline", offline);
    };
  }, [channelId, onSessionExpired, onUnavailable, live, cache]);

  useLayoutEffect(() => {
    controls.current?.select(targetKind && targetId ? { kind: targetKind, id: targetId } : undefined);
  }, [channelId, targetKind, targetId, targetVisit, onSessionExpired, onUnavailable]);

  const current = state?.channelId === channelId ? state : undefined;
  const selectedTarget = current?.targetKey === targetKey ? current : undefined;
  return { snapshot: current?.snapshot, position: current?.position, status: current?.status ?? "connecting", refresh, reload, loadPage, hasLiveDeltas, supportsTyping, paging: current?.paging,
    targetStatus: targetKey ? selectedTarget?.targetStatus ?? "loading" : undefined, targetMessage: selectedTarget?.targetMessage };
}
