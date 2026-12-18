import { useCallback, useEffect, useRef, useState } from "react";
import type { NativePushRelayStatus } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

type Action = "check" | "claim" | "disconnect";

const statusMessage: Record<NativePushRelayStatus["status"], string> = {
  disconnected: "Connect to Eldstad Dash to enable notifications in the official app. Connecting shares this workspace’s address with Dash.",
  pending: "Native push is pending Eldstad approval.",
  connected: "Connected. Members can turn on Alerts in the Eldstad app.",
  unavailable: "App notification setup is unavailable on this instance.",
};

const failureMessage: Record<Action, string> = {
  check: "Could not check the notification setup. Try again.",
  claim: "Could not open the Eldstad dashboard. Try again.",
  disconnect: "Could not disconnect app notifications. Try again.",
};

function safeDashboardLink(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.pathname !== "/claim" || !/^#[A-Za-z0-9_-]{43}$/.test(url.hash) || url.search || url.username || url.password) return;
  const loopback = ["localhost", "127.0.0.1", "[::1]"];
  const localRelay = loopback.includes(window.location.hostname) && loopback.includes(url.hostname)
    && (url.protocol === "http:" || url.protocol === "https:");
  if (url.origin === "https://dash.eldstad.cloud" || localRelay) return url.href;
}

export function useWorkspacePushRelay(enabled: boolean, onSessionExpired: () => void) {
  const active = useRef<AbortController>(null);
  const [status, setStatus] = useState<NativePushRelayStatus["status"]>();
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState<string>();
  const [dashboardUrl, setDashboardUrl] = useState<string>();
  const [hasUnreachableEnrollment, setHasUnreachableEnrollment] = useState(false);

  const run = useCallback(async (action: Action) => {
    if (!enabled || active.current) return;
    const request = new AbortController();
    active.current = request;
    setPending(action);
    setError(undefined);
    if (action !== "check") setDashboardUrl(undefined);
    try {
      if (action === "disconnect") {
        await api.disconnectWorkspacePushRelay(request.signal);
        if (!request.signal.aborted) {
          setStatus("disconnected");
          setHasUnreachableEnrollment(false);
        }
      } else if (action === "claim") {
        const result = await api.claimWorkspacePushRelay(request.signal);
        const url = safeDashboardLink(result.url);
        if (!url) throw new Error(failureMessage.claim);
        if (!request.signal.aborted) {
          setDashboardUrl(url);
          setHasUnreachableEnrollment(false);
        }
      } else {
        const result = await api.workspacePushRelay(request.signal);
        if (!request.signal.aborted) {
          setStatus(result.status);
          if (result.status === "disconnected" || result.status === "unavailable") setDashboardUrl(undefined);
          setHasUnreachableEnrollment(false);
        }
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (action === "check" && cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
        setStatus("unavailable");
        setDashboardUrl(undefined);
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

  return { status, pending, error, dashboardUrl, hasUnreachableEnrollment, run };
}

export function WorkspacePushRelayControls({ relay, canDisconnect = false }: {
  relay: ReturnType<typeof useWorkspacePushRelay>;
  canDisconnect?: boolean;
}) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const dashboardLink = useRef<HTMLAnchorElement>(null);
  const { status, pending, error, dashboardUrl, hasUnreachableEnrollment, run } = relay;
  const connectAvailable = status === "disconnected" || status === "pending" || status === "connected";
  const disconnectAvailable = canDisconnect && (status === "pending" || status === "connected" || Boolean(dashboardUrl) || hasUnreachableEnrollment);
  const checkAvailable = status === "pending" || Boolean(dashboardUrl) || (Boolean(error) && status !== "disconnected");
  useEffect(() => {
    if (dashboardUrl) dashboardLink.current?.focus();
  }, [dashboardUrl]);
  return <div className="workspace-push-relay" aria-busy={Boolean(pending)}>
    {!status && !error && <p className="input-hint" role="status">Checking app notification setup…</p>}
    {status && <p className="input-hint" role="status">{dashboardUrl && status !== "connected"
      ? "Open the dashboard to confirm this workspace." : statusMessage[status]}</p>}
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
      {dashboardUrl && <a className="primary workspace-push-relay-link" href={dashboardUrl} ref={dashboardLink} rel="noreferrer">
        Open Eldstad dashboard
      </a>}
      {connectAvailable && <button type="button" className={dashboardUrl ? "secondary" : "primary"} disabled={Boolean(pending)}
        onClick={() => void run("claim")}>{pending === "claim" ? "Preparing dashboard link…" : dashboardUrl ? "Get a new link"
          : status === "connected" ? "Manage in Eldstad dashboard" : "Connect to Dash"}</button>}
      {checkAvailable && <button type="button" className="secondary" disabled={Boolean(pending)}
        onClick={() => void run("check")}>{pending === "check" ? "Checking…" : "Check status"}</button>}
      {disconnectAvailable && <button type="button" className="text-button" disabled={Boolean(pending)}
        onClick={() => setConfirmDisconnect(true)}>Disconnect</button>}
    </div>}
  </div>;
}
