import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError, messageForError } from "./api";
import type { SecuritySession } from "./api";

const browsers = [
  [/\b(?:Edg|EdgA|EdgiOS)\//, "Edge"], [/\b(?:OPR|OPiOS)\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"], [/\b(?:Chrome|CriOS)\//, "Chrome"], [/\bSafari\//, "Safari"],
] as const;
const devices = [
  [/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Windows/, "Windows"],
  [/Macintosh/, "Mac"], [/CrOS/, "Chromebook"], [/Linux/, "Linux"],
] as const;
const sessionDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function sessionLabel(userAgent: string | null) {
  if (!userAgent) return "Unknown device";
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1];
  const device = devices.find(([pattern]) => pattern.test(userAgent))?.[1];
  return browser && device ? `${browser} on ${device}` : browser ?? device ?? "Unknown device";
}

type SignOut = { id: string; name: string } | "others";

export function SessionSettings({ active, disabled, onPendingChange, onSessionExpired }: {
  active: boolean;
  disabled: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const heading = useId();
  const request = useRef<AbortController>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [sessions, setSessions] = useState<SecuritySession[]>();
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<SignOut>();
  const [confirmOthers, setConfirmOthers] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const otherSessions = sessions?.some((session) => !session.current) ?? false;
  const blocked = disabled || loading;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    api.securitySessions(controller.signal).then(({ sessions: next }) => {
      if (!controller.signal.aborted) setSessions(next.sort((a, b) =>
        Number(b.current) - Number(a.current) || b.createdAt.localeCompare(a.createdAt)));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setNotice({ error: true, text: messageForError(cause, "Could not load your active sessions.") });
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [active, attempt, onSessionExpired]);

  useEffect(() => () => request.current?.abort(), []);

  async function signOut(target: SignOut) {
    if (request.current || blocked) return;
    const controller = new AbortController();
    request.current = controller;
    onPendingChange(true);
    setPending(target);
    setNotice(undefined);
    try {
      if (target === "others") await api.revokeOtherSecuritySessions(controller.signal);
      else await api.revokeSecuritySession(target.id, controller.signal);
      if (controller.signal.aborted) return;
      setConfirmOthers(false);
      setSessions((previous) => previous?.filter((session) => target === "others" ? session.current : session.id !== target.id));
      setNotice({ text: target === "others" ? "Signed out all other sessions." : `Signed out ${target.name}.` });
      requestAnimationFrame(() => refreshButton.current?.focus());
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setNotice({ error: true, text: messageForError(cause, "Could not sign out the session. Try again.") });
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
      }
    }
  }

  return <section className="security-section" aria-labelledby={heading}>
    <div className="security-section-heading">
      <h4 id={heading}>Active sessions</h4>
      <button type="button" className="secondary" ref={refreshButton} disabled={blocked} onClick={() => {
        setNotice(undefined);
        setAttempt((previous) => previous + 1);
      }}>Refresh</button>
    </div>
    {loading && !sessions && <p role="status" className="input-hint">Loading active sessions…</p>}
    {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "form-error" : "members-notice"}>{notice.text}</p>}
    {sessions?.length === 0 && <p className="input-hint">No active sessions.</p>}
    {!!sessions?.length && <ul className="security-list">
      {sessions.map((session) => {
        const name = sessionLabel(session.userAgent);
        const isPending = pending !== "others" && pending?.id === session.id;
        return <li key={session.id} className="security-row">
          <div className="security-row-details">
            <strong>{name}{session.current && <span className="security-current">This device</span>}</strong>
            <p className="input-hint">Signed in <time dateTime={session.createdAt}>{sessionDate.format(new Date(session.createdAt))}</time></p>
          </div>
          {!session.current && <button type="button" className="secondary" aria-label={`Sign out ${name}`} disabled={blocked || confirmOthers}
            onClick={() => void signOut({ id: session.id, name })}>{isPending ? "Signing out…" : "Sign out"}</button>}
        </li>;
      })}
    </ul>}
    {otherSessions && (confirmOthers ? <div className="security-confirm">
      <p>Sign out every session except this one?</p>
      <div className="security-actions">
        <button type="button" className="secondary" disabled={blocked} onClick={() => void signOut("others")}>
          {pending === "others" ? "Signing out…" : "Sign out other sessions"}</button>
        <button type="button" className="secondary" disabled={blocked} onClick={() => setConfirmOthers(false)}>Cancel</button>
      </div>
    </div> : <button type="button" className="secondary" disabled={blocked} onClick={() => setConfirmOthers(true)}>Sign out all other sessions</button>)}
  </section>;
}
