import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { useVisibleQuery } from "./chat-data";

type SharedSnapshot = Awaited<ReturnType<typeof api.sharedSnapshot>>;
type SharedState = {
  channelId: string;
  status: "connecting" | "online" | "offline" | "unavailable";
  snapshot?: SharedSnapshot;
};

export function useSharedDirectory(onSessionExpired: () => void) {
  const { data: directory, refresh } = useVisibleQuery(api.sharedChannels, onSessionExpired);
  return { directory, refresh };
}

export function useSharedChatData(channelId: string | undefined, onSessionExpired: () => void, onUnavailable: () => void) {
  const [state, setState] = useState<SharedState>();
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    refreshRef.current = () => {};
    if (!channelId) return;
    const selected = channelId;
    const controller = new AbortController();
    let refreshing = false;
    let queued = false;
    let unavailable = false;
    let postingRestricted = false;
    setState({ channelId: selected, status: "connecting" });

    function clearOffline() {
      if (!unavailable) setState({ channelId: selected, status: "offline" });
    }

    async function reload() {
      queued = true;
      if (refreshing || unavailable || controller.signal.aborted) return;
      refreshing = true;
      try {
        while (queued && !unavailable && !controller.signal.aborted) {
          queued = false;
          if (!navigator.onLine) {
            clearOffline();
            return;
          }
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
            const next = await api.sharedSnapshot(selected, signal);
            if (controller.signal.aborted) return;
            if (!navigator.onLine) {
              clearOffline();
              return;
            }
            if (next.channel.id !== selected) throw new Error("The response loaded another channel.");
            if (!next.offline) postingRestricted = next.channel.canPost === false;
            setState({
              channelId: selected,
              status: next.offline ? "offline" : "online",
              snapshot: next.offline ? {
                ...next, messages: [],
                channel: postingRestricted ? { ...next.channel, canPost: false } : next.channel,
              } : next,
            });
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof ApiError && error.status === 401) {
              onSessionExpired();
              return;
            }
            if (error instanceof ApiError && [400, 403, 404].includes(error.status)) {
              unavailable = true;
              setState({ channelId: selected, status: "unavailable" });
              onUnavailable();
            } else clearOffline();
          }
        }
      } finally {
        refreshing = false;
      }
    }

    const refreshWhileVisible = () => { if (document.visibilityState === "visible") void reload(); };
    refreshRef.current = reload;
    const timer = window.setInterval(refreshWhileVisible, 1_500);
    document.addEventListener("visibilitychange", refreshWhileVisible);
    window.addEventListener("online", reload);
    window.addEventListener("offline", clearOffline);
    window.addEventListener("focus", reload);
    void reload();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhileVisible);
      window.removeEventListener("online", reload);
      window.removeEventListener("offline", clearOffline);
      window.removeEventListener("focus", reload);
    };
  }, [channelId, onSessionExpired, onUnavailable]);

  const current = state?.channelId === channelId ? state : undefined;
  return { snapshot: current?.snapshot, status: current?.status ?? "connecting", refresh };
}
