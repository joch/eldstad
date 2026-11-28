import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatSnapshot } from "@eldstad/protocol";
import { api, ApiError, channelEventsUrl } from "./api";

export function useChannelDirectory(onSessionExpired: () => void) {
  const { data: directory, failed, refresh } = useVisibleQuery(api.listChannels, onSessionExpired);
  return { directory, failed, refresh };
}

export function useActivity(onSessionExpired: () => void) {
  return useVisibleQuery(api.activity, onSessionExpired);
}

export function useSavedMessages(onSessionExpired: () => void) {
  return useVisibleQuery(api.savedMessages, onSessionExpired, 15_000);
}

export function useVisibleQuery<Result>(load: (signal: AbortSignal) => Promise<Result>, onSessionExpired: () => void, refreshInterval = 5_000) {
  const [data, setData] = useState<Result>();
  const [failed, setFailed] = useState(false);
  const refreshRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    const controller = new AbortController();
    let refreshing = false;
    const waiting: ((refreshed: boolean) => void)[] = [];

    async function drain() {
      refreshing = true;
      while (waiting.length) {
        const requests = waiting.splice(0);
        let refreshed = false;
        if (!controller.signal.aborted) {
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

    const refreshWhileVisible = () => { if (document.visibilityState === "visible") void reload(); };
    refreshRef.current = reload;
    const timer = window.setInterval(refreshWhileVisible, refreshInterval);
    document.addEventListener("visibilitychange", refreshWhileVisible);
    window.addEventListener("focus", reload);
    window.addEventListener("online", reload);
    void reload();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhileVisible);
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", reload);
    };
  }, [load, onSessionExpired, refreshInterval]);

  return { data, failed, refresh };
}

type ChannelState = { channelId: string; status: "connecting" | "online" | "offline" | "unavailable"; snapshot?: ChatSnapshot };

export function useChatData(channelId: string | undefined, onSessionExpired: () => void, onUnavailable: () => void) {
  const [state, setState] = useState<ChannelState>();
  const refreshRef = useRef<() => void>(() => {});
  const retry = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    refreshRef.current = () => {};
    if (!channelId) return;
    const selected = channelId;
    const controller = new AbortController();
    let connection: EventSource | undefined;
    let reconnectTimer: number | undefined;
    let refreshing = false;
    let queued = false;
    let unavailable = false;

    setState({ channelId: selected, status: "connecting" });

    function setStatus(status: ChannelState["status"]) {
      setState((previous) => previous?.channelId === selected ? { ...previous, status } : previous);
    }

    async function refresh() {
      queued = true;
      if (refreshing || controller.signal.aborted) return;
      refreshing = true;
      try {
        while (queued && !controller.signal.aborted) {
          queued = false;
          try {
            const next = await api.snapshot(selected, controller.signal);
            if (controller.signal.aborted) return;
            if (next.channel.id !== selected) throw new Error("The response loaded another channel.");
            unavailable = false;
            setState((previous) => {
              const current = previous?.channelId === selected ? previous : undefined;
              return {
                channelId: selected,
                status: connection?.readyState === EventSource.OPEN ? "online" : current?.status === "offline" ? "offline" : "connecting",
                snapshot: current?.snapshot && current.snapshot.cursor > next.cursor ? current.snapshot : next,
              };
            });
            if (!connection) connect(next.cursor);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof ApiError && error.status === 401) {
              cancelReconnect();
              onSessionExpired();
              return;
            }
            if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
              cancelReconnect();
              connection?.close();
              connection = undefined;
              setState({ channelId: selected, status: "unavailable" });
              if (!unavailable) onUnavailable();
              unavailable = true;
              return;
            }
            setStatus("offline");
          }
        }
      } finally {
        refreshing = false;
      }
    }

    function connect(cursor: number) {
      const source = new EventSource(channelEventsUrl(selected, cursor));
      connection = source;
      source.addEventListener("change", refresh);
      source.addEventListener("reset", refresh);
      source.onopen = () => {
        if (controller.signal.aborted || connection !== source) return;
        setStatus("online");
        void refresh();
      };
      source.onerror = () => {
        if (controller.signal.aborted || connection !== source) return;
        setStatus("offline");
        // A rejected HTTP request closes the EventSource without its usual automatic retry.
        if (source.readyState === EventSource.CLOSED && reconnectTimer === undefined) {
          reconnectTimer = window.setTimeout(retry, 5_000);
        }
        void refresh();
      };
    }

    function cancelReconnect() {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }

    function retry() {
      cancelReconnect();
      if (connection?.readyState === EventSource.CLOSED) {
        connection.close();
        connection = undefined;
      }
      void refresh();
    }

    const offline = () => setStatus("offline");
    refreshRef.current = retry;
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    window.addEventListener("offline", offline);
    void refresh();
    return () => {
      controller.abort();
      cancelReconnect();
      connection?.close();
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      window.removeEventListener("offline", offline);
    };
  }, [channelId, onSessionExpired, onUnavailable]);

  const current = state?.channelId === channelId ? state : undefined;
  return { snapshot: current?.snapshot, status: current?.status ?? "connecting", refresh: retry };
}
