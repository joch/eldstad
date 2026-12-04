import { useCallback, useEffect, useRef, useState } from "react";
import type { NativePushRelayStatus } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

type Action = "check" | "enroll" | "disconnect";

const statusMessage: Record<NativePushRelayStatus["status"], string> = {
  disconnected: "Connect this workspace so members can receive mentions in the official Eldstad app.",
  pending: "Pending approval. You can continue using the workspace while Eldstad reviews your request.",
  connected: "Connected. Members can turn on Alerts in the Eldstad app.",
  unavailable: "App notification setup is unavailable on this instance.",
};

const failureMessage: Record<Action, string> = {
  check: "Could not check the notification setup. Try again.",
  enroll: "Could not submit the notification setup request. Try again.",
  disconnect: "Could not disconnect app notifications. Try again.",
};

export function useWorkspacePushRelay(enabled: boolean, onSessionExpired: () => void) {
  const active = useRef<AbortController>(null);
  const [status, setStatus] = useState<NativePushRelayStatus["status"]>();
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState<string>();
  const [hasUnreachableEnrollment, setHasUnreachableEnrollment] = useState(false);

  const run = useCallback(async (action: Action) => {
    if (!enabled || active.current) return;
    const request = new AbortController();
    active.current = request;
    setPending(action);
    setError(undefined);
    try {
      if (action === "disconnect") {
        await api.disconnectWorkspacePushRelay(request.signal);
        if (!request.signal.aborted) {
          setStatus("disconnected");
          setHasUnreachableEnrollment(false);
        }
      } else {
        const result = await (action === "enroll"
          ? api.enrollWorkspacePushRelay(request.signal)
          : api.workspacePushRelay(request.signal));
        if (!request.signal.aborted) {
          setStatus(result.status);
          setHasUnreachableEnrollment(false);
        }
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (action === "check" && cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
        setStatus("unavailable");
        setHasUnreachableEnrollment(false);
      } else {
        setError(messageForError(cause, failureMessage[action]));
        if (action === "check" && cause instanceof ApiError && cause.code === "NATIVE_PUSH_RELAY_UNREACHABLE") {
          setHasUnreachableEnrollment(true);
        }
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        setPending(undefined);
      }
    }
  }, [enabled, onSessionExpired]);

  useEffect(() => {
    if (!enabled) return;
    void run("check");
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [enabled, run]);

  return { status, pending, error, hasUnreachableEnrollment, run };
}

export function WorkspacePushRelayControls({ relay, canDisconnect = false }: {
  relay: ReturnType<typeof useWorkspacePushRelay>;
  canDisconnect?: boolean;
}) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const { status, pending, error, hasUnreachableEnrollment, run } = relay;
  const disconnectAvailable = canDisconnect && (status === "pending" || status === "connected" || hasUnreachableEnrollment);
  const checkAvailable = status === "pending" || (Boolean(error) && status !== "disconnected");
  return <div className="workspace-push-relay" aria-busy={Boolean(pending)}>
    {!status && !error && <p className="input-hint" role="status">Checking app notification setup…</p>}
    {status && <p className="input-hint" role="status">{statusMessage[status]}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {confirmDisconnect && disconnectAvailable ? <>
      <p className="input-hint">This stops app notifications for all members of this workspace.</p>
      <div className="workspace-push-relay-actions">
        <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setConfirmDisconnect(false)}>Cancel</button>
        <button type="button" className="primary" disabled={Boolean(pending)} onClick={async () => {
          await run("disconnect");
          setConfirmDisconnect(false);
        }}>{pending === "disconnect" ? "Disconnecting…" : "Disconnect app notifications"}</button>
      </div>
    </> : <div className="workspace-push-relay-actions">
      {status === "disconnected" && <button type="button" className="primary" disabled={Boolean(pending)}
        onClick={() => void run("enroll")}>{pending === "enroll" ? "Requesting setup…" : "Set up app notifications"}</button>}
      {checkAvailable && <button type="button" className="secondary" disabled={Boolean(pending)}
        onClick={() => void run("check")}>{pending === "check" ? "Checking…" : "Check status"}</button>}
      {disconnectAvailable && <button type="button" className="text-button" disabled={Boolean(pending)}
        onClick={() => setConfirmDisconnect(true)}>Disconnect</button>}
    </div>}
  </div>;
}
