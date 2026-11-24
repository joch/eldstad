import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatSnapshot } from "@eldstad/protocol";
import { api, ApiError, channelEventsUrl } from "./api";

export function useChannelDirectory(onSessionExpired: () => void) {
  const { data: directory, failed, refresh } = useVisibleQuery(api.listChannels, onSessionExpired);
  return { directory, failed, refresh };
}

export function useThreadActivity(onSessionExpired: () => void) {
  const { data, failed, refresh } = useVisibleQuery(api.activity, onSessionExpired);
  return { threads: data?.threads, failed, refresh };
}

function useVisibleQuery<Result>(load: (signal: AbortSignal) => Promise<Result>, onSessionExpired: () => void) {
  const [data, setData] = useState<Result>();
  const [failed, setFailed] = useState(false);
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    const controller = new AbortController();
    let refreshing = false;
    let queued = false;

    async function reload() {
      queued = true;
      if (refreshing || controller.signal.aborted) return;
      refreshing = true;
      try {
        while (queued && !controller.signal.aborted) {
          queued = false;
          try {
            const next = await load(controller.signal);
            if (controller.signal.aborted) return;
            setData(next);
            setFailed(false);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof ApiError && error.status === 401) onSessionExpired();
            else {
              if (error instanceof ApiError && error.status === 403) setData(undefined);
              setFailed(true);
            }
          }
        }
      } finally {
        refreshing = false;
      }
    }

    const refreshWhileVisible = () => { if (document.visibilityState === "visible") void reload(); };
    refreshRef.current = reload;
    const timer = window.setInterval(refreshWhileVisible, 5_000);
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
  }, [load, onSessionExpired]);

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
              onSessionExpired();
              return;
            }
            if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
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
      connection = new EventSource(channelEventsUrl(selected, cursor));
      connection.addEventListener("change", refresh);
      connection.addEventListener("reset", refresh);
      connection.onopen = () => {
        setStatus("online");
        void refresh();
      };
      connection.onerror = () => {
        setStatus("offline");
        void refresh();
      };
    }

    function retry() {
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
      connection?.close();
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      window.removeEventListener("offline", offline);
    };
  }, [channelId, onSessionExpired, onUnavailable]);

  const current = state?.channelId === channelId ? state : undefined;
  return { snapshot: current?.snapshot, status: current?.status ?? "connecting", refresh: retry };
}
