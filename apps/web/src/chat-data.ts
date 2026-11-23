import { useEffect, useRef, useState } from "react";
import type { ChatSnapshot } from "@eldstad/protocol";
import { api, ApiError } from "./api";

export function useChatData(onSessionExpired: () => void) {
  const [snapshot, setSnapshot] = useState<ChatSnapshot>();
  const [status, setStatus] = useState<"connecting" | "online" | "offline">("connecting");
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    const controller = new AbortController();
    let connection: EventSource | undefined;
    let refreshing = false;
    let queued = false;

    async function refresh() {
      queued = true;
      if (refreshing || controller.signal.aborted) return;
      refreshing = true;
      try {
        while (queued && !controller.signal.aborted) {
          queued = false;
          try {
            const next = await api.snapshot(controller.signal);
            if (controller.signal.aborted) return;
            setSnapshot((previous) => previous && previous.cursor > next.cursor ? previous : next);
            if (!connection) connect(next.cursor);
            if (connection?.readyState === EventSource.OPEN) setStatus("online");
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof ApiError && error.status === 401) {
              onSessionExpired();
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
      connection = new EventSource(`/api/chat/events?after=${encodeURIComponent(cursor)}`);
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
    window.addEventListener("offline", offline);
    void refresh();
    return () => {
      controller.abort();
      connection?.close();
      window.removeEventListener("online", retry);
      window.removeEventListener("offline", offline);
    };
  }, [onSessionExpired]);

  return { snapshot, status, refresh: () => refreshRef.current() };
}
