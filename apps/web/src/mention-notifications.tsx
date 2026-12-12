import { useEffect, useId, useRef, useState } from "react";
import type { ChatPushPreferences, UpdateChatPushPreferences } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { channelNotificationOptions, defaultNotificationHint } from "./channel-notification-options";
import { OptionPicker } from "./search-channel-picker";

const ownerKey = "eldstad.mention-push";
let memoryOwner: string | null = null;
let changing: AbortController | undefined;

function supportsPush(): boolean {
  return window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function ownerMarker() {
  try { return localStorage.getItem(ownerKey); } catch { return memoryOwner; }
}

function setOwnerMarker(marker: string | null) {
  memoryOwner = marker;
  try {
    if (marker) localStorage.setItem(ownerKey, marker);
    else localStorage.removeItem(ownerKey);
  } catch {
    // Push still works for this page when storage is unavailable.
  }
}

async function markerFor(userId: string, subscription: PushSubscription) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(subscription.endpoint));
  return JSON.stringify([userId, Array.from(new Uint8Array(hash))]);
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([work, new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  })]);
}

function sameKey(subscription: PushSubscription, key: Uint8Array<ArrayBuffer>) {
  const current = subscription.options.applicationServerKey;
  return current !== null && current.byteLength === key.byteLength
    && new Uint8Array(current).every((byte, index) => byte === key[index]);
}

async function forget(subscription: PushSubscription, signal: AbortSignal) {
  const [server, browser] = await Promise.allSettled([
    api.removePushSubscription(subscription.endpoint, signal), subscription.unsubscribe(),
  ]);
  if (server.status === "rejected" && browser.status === "rejected") throw server.reason;
}

export async function clearMentionPushOnSignOut(userId: string) {
  changing?.abort();
  if (!supportsPush()) return;
  const signal = AbortSignal.timeout(1_500);
  try {
    const registration = await untilAborted(navigator.serviceWorker.getRegistration(), signal);
    const subscription = await untilAborted(registration?.pushManager.getSubscription() ?? Promise.resolve(null), signal);
    const marker = ownerMarker();
    if (subscription && marker && marker !== await markerFor(userId, subscription)) return;

    setOwnerMarker(null);
    if (subscription) await untilAborted(forget(subscription, signal), signal);
  } catch {
    // A settings or provider failure should not prevent sign-out.
  }
}

type State = { kind: "loading" | "disabled" | "unsupported" | "failed" }
  | { kind: "ready"; manager: PushManager; key: Uint8Array<ArrayBuffer>; subscription: PushSubscription | null; enabled: boolean };
const defaultOptions = [
  { id: "standard", label: "Mentions + optional replies" },
  ...channelNotificationOptions,
] as const;
const notificationPreferences = [
  { key: "followedThreads", label: "Replies in followed threads", error: "Could not save followed-thread notifications. Try again." },
  { key: "moderationReports", label: "New moderation reports", error: "Could not save moderation notifications. Try again." },
] as const;

export function MentionNotifications({ userId, signingOut, onSessionExpired }: {
  userId: string;
  signingOut: boolean;
  onSessionExpired: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [blocked, setBlocked] = useState(false);
  const [preferences, setPreferences] = useState<Partial<ChatPushPreferences>>({});
  const [pending, setPending] = useState<keyof ChatPushPreferences>();
  const [failed, setFailed] = useState<keyof ChatPushPreferences>();
  const preferenceRequest = useRef<AbortController>(undefined);
  const preferenceId = useId();

  useEffect(() => {
    const controller = new AbortController();
    async function inspect() {
      try {
        const { publicKey, defaultChannelMode, followedThreads, moderationReports } = await api.pushConfig(controller.signal);
        if (controller.signal.aborted) return;
        setPreferences((previous) => ({
          defaultChannelMode: previous.defaultChannelMode === undefined ? defaultChannelMode : previous.defaultChannelMode,
          ...(publicKey && typeof followedThreads === "boolean" && { followedThreads: previous.followedThreads ?? followedThreads }),
          ...(publicKey && typeof moderationReports === "boolean" && { moderationReports: previous.moderationReports ?? moderationReports }),
        }));
        if (!publicKey) return setState({ kind: "disabled" });
        if (!supportsPush()) return setState({ kind: "unsupported" });
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]);
        const registration = await untilAborted(navigator.serviceWorker.ready, signal);
        const manager = registration.pushManager;
        const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
        const subscription = await untilAborted(manager.getSubscription(), signal);
        const enabled = Boolean(subscription && sameKey(subscription, key) && await markerFor(userId, subscription) === ownerMarker());
        if (!controller.signal.aborted) {
          setState({ kind: "ready", manager, key, subscription, enabled });
          setBlocked(Notification.permission === "denied");
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) onSessionExpired();
        else if (error instanceof ApiError && error.status === 404) setState({ kind: "disabled" });
        else setState({ kind: "failed" });
      }
    }
    void inspect();
    return () => controller.abort();
  }, [userId, attempt, onSessionExpired]);

  useEffect(() => {
    if (state.kind !== "ready") return;
    const refreshPermission = () => setBlocked(Notification.permission === "denied");
    const refreshFromOtherTab = (event: StorageEvent) => {
      if (event.key === ownerKey && !changing) setAttempt((previous) => previous + 1);
    };
    window.addEventListener("focus", refreshPermission);
    window.addEventListener("storage", refreshFromOtherTab);
    document.addEventListener("visibilitychange", refreshPermission);
    return () => {
      window.removeEventListener("focus", refreshPermission);
      window.removeEventListener("storage", refreshFromOtherTab);
      document.removeEventListener("visibilitychange", refreshPermission);
    };
  }, [state.kind]);

  useEffect(() => () => preferenceRequest.current?.abort(), []);

  async function savePreference(changed: UpdateChatPushPreferences, trigger?: HTMLButtonElement) {
    if (preferenceRequest.current || signingOut) return;
    const key = "defaultChannelMode" in changed ? "defaultChannelMode"
      : "followedThreads" in changed ? "followedThreads" : "moderationReports";
    const controller = new AbortController();
    preferenceRequest.current = controller;
    setPending(key);
    setFailed(undefined);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
      await api.updatePushPreferences(changed, signal);
      if (!controller.signal.aborted) setPreferences((previous) => ({ ...previous, ...changed }));
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setFailed(key);
    } finally {
      preferenceRequest.current = undefined;
      setPending(undefined);
      if (trigger && !controller.signal.aborted) requestAnimationFrame(() => {
        if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
      });
    }
  }

  async function toggle() {
    if (state.kind !== "ready" || changing || signingOut) return;
    const controller = new AbortController();
    const requestSignal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    const remove = (subscription: PushSubscription) => {
      const signal = requestSignal();
      return untilAborted(forget(subscription, signal), signal);
    };
    changing = controller;
    setSaving(true);
    setError("");
    let newSubscription: PushSubscription | undefined;
    try {
      if (state.enabled && state.subscription) {
        await remove(state.subscription);
        setOwnerMarker(null);
        if (!controller.signal.aborted) setState({ ...state, subscription: null, enabled: false });
      } else {
        let subscription = state.subscription;
        if (subscription && !sameKey(subscription, state.key)) {
          await remove(subscription);
          controller.signal.throwIfAborted();
          subscription = null;
        }
        // Call the browser's permission-triggering API directly from the click.
        if (!subscription) {
          subscription = await state.manager.subscribe({ applicationServerKey: state.key, userVisibleOnly: true });
          newSubscription = subscription;
        }
        const { keys } = subscription.toJSON();
        if (!keys?.p256dh || !keys.auth) throw new Error("Incomplete push subscription.");
        const marker = await markerFor(userId, subscription);
        controller.signal.throwIfAborted();
        await api.addPushSubscription({ endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, requestSignal());
        controller.signal.throwIfAborted();
        setOwnerMarker(marker);
        setState({ ...state, subscription, enabled: true });
      }
    } catch (error) {
      if (newSubscription) void newSubscription.unsubscribe().catch(() => {});
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) onSessionExpired();
        else if (Notification.permission !== "denied") {
          setError(state.enabled ? "Could not turn off notifications. Try again." : "Could not turn on notifications. Try again.");
        }
        setBlocked(Notification.permission === "denied");
      }
    } finally {
      changing = undefined;
      setSaving(false);
    }
  }

  const enabled = state.kind === "ready" && state.enabled && !blocked;
  const { defaultChannelMode } = preferences;
  const defaultHint = preferenceId + "-default-hint";
  const description = state.kind === "loading" ? "Checking notification settings…"
    : state.kind === "disabled" ? "Web push is disabled in this workspace."
    : state.kind === "unsupported" ? "Web push is unavailable here. On iPhone or iPad, open the web app from the Home Screen. In the native app, use the workspace bell."
    : state.kind === "failed" ? "Could not check notification settings."
    : blocked ? "Allow notifications for Eldstad in your device or browser settings."
    : enabled ? "Notifications are on in this browser."
    : "Get notifications in this browser.";

  return <section className="mention-notifications" aria-label="Push notifications">
    <div>
      <h2>Browser notifications</h2>
      <p>{description}</p>
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
    {state.kind === "failed" && <button type="button" className="secondary" onClick={() => {
      setState({ kind: "loading" });
      setAttempt((value) => value + 1);
    }}>Try again</button>}
    {state.kind === "ready" && (!blocked || state.enabled) && <button type="button" className="secondary"
      disabled={saving || signingOut} onClick={() => void toggle()}>
      {saving ? "Saving…" : state.enabled ? "Turn off" : "Turn on"}
    </button>}
    {defaultChannelMode !== undefined && <div className="notification-preference notification-default">
      <OptionPicker label="Default channel notifications" stacked floating options={defaultOptions}
        value={defaultChannelMode ?? "standard"} disabled={!!pending || signingOut} descriptionId={defaultHint}
        onChange={(mode, trigger) => void savePreference({ defaultChannelMode: mode === "standard" ? null : mode }, trigger)} />
      <p id={defaultHint}>{defaultNotificationHint(defaultChannelMode, preferences.followedThreads)}{" "}
        Applies across devices to channels set to “Use my defaults” in this workspace.</p>
      {pending === "defaultChannelMode" && <p role="status">Saving…</p>}
      {failed === "defaultChannelMode" && <p className="form-error" role="alert">Could not save your channel default. Try again.</p>}
    </div>}
    {notificationPreferences.map(({ key, label, error: failure }) => {
      const preference = preferences[key];
      if (preference === undefined) return null;
      const fieldId = `${preferenceId}-${key}`;
      return <div className="notification-preference" key={key}>
        <label>
          <span>
            <strong id={fieldId}>{label}</strong>
            <span id={`${fieldId}-hint`} className="notification-preference-hint">
              {key === "followedThreads" ? "Web only. Applies when you choose “Mentions + optional replies”."
                : "Applies on devices with notifications turned on."}
            </span>
          </span>
          <input type="checkbox" role="switch" aria-labelledby={fieldId} aria-describedby={`${fieldId}-hint`}
            checked={preference} aria-disabled={!!pending || signingOut}
            onChange={() => void savePreference(key === "followedThreads"
              ? { followedThreads: !preference } : { moderationReports: !preference })} />
          <span className="notification-preference-switch" aria-hidden="true" />
        </label>
        {pending === key && <p className="sr-only" role="status">Saving…</p>}
        {failed === key && <p className="form-error" role="alert">{failure}</p>}
      </div>;
    })}
  </section>;
}
