import { useCallback, useEffect, useRef, useState } from "react";
import type { FederationChannel } from "@eldstad/protocol";
import { api, ApiError } from "./api";

type SharedDirectory = { channels: FederationChannel[]; canJoin: boolean };
type SharedSnapshot = Awaited<ReturnType<typeof api.sharedSnapshot>>;
type SharedState = {
  channelId: string;
  status: "connecting" | "online" | "offline" | "unavailable";
  snapshot?: SharedSnapshot;
};

export function useSharedDirectory(onSessionExpired: () => void) {
  const [directory, setDirectory] = useState<SharedDirectory>();
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);

  useEffect(() => {
    const controller = new AbortController();
    let request = 0;
    async function reload() {
      const current = ++request;
      try {
        const result = await api.sharedChannels(controller.signal);
        if (!controller.signal.aborted && current === request) setDirectory(result);
      } catch (error) {
        if (!controller.signal.aborted && error instanceof ApiError && error.status === 401) onSessionExpired();
      }
    }
    refreshRef.current = reload;
    window.addEventListener("focus", reload);
    window.addEventListener("online", reload);
    void reload();
    return () => {
      controller.abort();
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", reload);
    };
  }, [onSessionExpired]);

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
    setState({ channelId: selected, status: "connecting" });

    async function reload() {
      queued = true;
      if (refreshing || unavailable || controller.signal.aborted) return;
      refreshing = true;
      try {
        while (queued && !unavailable && !controller.signal.aborted) {
          queued = false;
          try {
            const next = await api.sharedSnapshot(selected, controller.signal);
            if (controller.signal.aborted) return;
            if (next.channel.id !== selected) throw new Error("The response loaded another channel.");
            setState((previous) => ({
              channelId: selected,
              status: next.offline ? "offline" : "online",
              snapshot: next.offline && previous?.channelId === selected && previous.snapshot
                ? { ...next, messages: previous.snapshot.messages } : next,
            }));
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
            } else {
              setState((previous) => previous?.channelId === selected ? { ...previous, status: "offline" }
                : { channelId: selected, status: "offline" });
            }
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
    window.addEventListener("focus", reload);
    void reload();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhileVisible);
      window.removeEventListener("online", reload);
      window.removeEventListener("focus", reload);
    };
  }, [channelId, onSessionExpired, onUnavailable]);

  const current = state?.channelId === channelId ? state : undefined;
  return { snapshot: current?.snapshot, status: current?.status ?? "connecting", refresh };
}
