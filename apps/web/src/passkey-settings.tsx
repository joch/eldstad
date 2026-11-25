import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Passkey } from "@better-auth/passkey/client";
import { ApiError, messageForError } from "./api";
import { browserSupportsPasskeys, loadPasskeyAuth, requirePasskeyResult } from "./passkey-auth";

type SavedPasskey = Pick<Passkey, "id" | "name" | "createdAt">;
type KeyChange = { kind: "add" } | { kind: "rename" | "remove"; passkey: SavedPasskey };
const passkeyDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function PasskeySettings({ disabled, onPendingChange, onSessionExpired }: {
  disabled: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const heading = useId();
  const nameId = useId();
  const actionButton = useRef<HTMLButtonElement>(null);
  const mutation = useRef(false);
  const [passkeys, setPasskeys] = useState<SavedPasskey[]>();
  const [change, setChange] = useState<KeyChange>();
  const [name, setName] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [pending, setPending] = useState(false);
  const canRegister = browserSupportsPasskeys();
  const loading = !passkeys && !notice;

  useEffect(() => {
    const controller = new AbortController();
    loadPasskeyAuth().then((auth) => {
      controller.signal.throwIfAborted();
      return auth.passkey.listUserPasskeys({ fetchOptions: { signal: controller.signal } });
    }).then((result) => {
      if (!controller.signal.aborted) setPasskeys(requirePasskeyResult(result, "Could not load your passkeys."));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setNotice({ error: true, text: messageForError(cause, "Could not load your passkeys.") });
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function select(next: KeyChange) {
    setNotice(undefined);
    setName(next.kind === "rename" ? next.passkey.name ?? "" : "");
    setChange(next);
  }

  function finish() {
    setChange(undefined);
    requestAnimationFrame(() => actionButton.current?.focus());
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!change || disabled || mutation.current) return;
    const nextName = name.trim();
    if (change.kind === "rename" && !nextName) return;
    mutation.current = true;
    setPending(true);
    onPendingChange(true);
    setNotice(undefined);
    try {
      const auth = await loadPasskeyAuth();
      if (change.kind === "add") {
        const passkey = requirePasskeyResult(await auth.passkey.addPasskey({ name: nextName || undefined }),
          "Could not add a passkey. Check your device and try again.");
        setPasskeys((previous) => [passkey, ...(previous ?? [])]);
        setNotice({ text: "Passkey added." });
      } else if (change.kind === "rename") {
        const { id } = change.passkey;
        requirePasskeyResult(await auth.passkey.updatePasskey({ id, name: nextName }), "Could not rename the passkey.");
        setPasskeys((previous) => previous?.map((passkey) => passkey.id === id ? { ...passkey, name: nextName } : passkey));
        setNotice({ text: "Passkey renamed." });
      } else {
        const { id } = change.passkey;
        requirePasskeyResult(await auth.passkey.deletePasskey({ id }), "Could not remove the passkey.");
        setPasskeys((previous) => previous?.filter((passkey) => passkey.id !== id));
        setNotice({ text: "Passkey removed." });
      }
      finish();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setNotice({ error: true, text: messageForError(cause, "Could not update your passkeys. Try again.") });
    } finally {
      mutation.current = false;
      setPending(false);
      onPendingChange(false);
    }
  }

  return <section className="security-section" aria-labelledby={heading}>
    <div className="security-section-heading">
      <h4 id={heading}>Passkeys</h4>
      <button className="secondary" type="button" ref={actionButton} disabled={disabled || !canRegister || !passkeys || Boolean(change)}
        onClick={() => select({ kind: "add" })}>Add passkey</button>
    </div>
    <p className="input-hint">Sign in with your device or security key.</p>
    {!canRegister && <p className="input-hint">Passkey setup needs a compatible browser and a secure connection.</p>}
    {loading && <p role="status" className="input-hint">Loading passkeys…</p>}
    {notice && !change && <p role={notice.error ? "alert" : "status"} className={notice.error ? "form-error" : "members-notice"}>{notice.text}</p>}
    {!passkeys && notice?.error && <button type="button" className="secondary" disabled={disabled} onClick={() => {
      setNotice(undefined);
      setAttempt((previous) => previous + 1);
    }}>Try again</button>}
    {passkeys?.length === 0 && <p className="input-hint">No passkeys added yet.</p>}
    {!!passkeys?.length && <ul className="security-list">
      {passkeys.map((passkey) => {
        const label = passkey.name || "Passkey";
        return <li className="security-row" key={passkey.id}>
          <div className="security-row-details">
            <strong>{label}</strong>
            <p className="input-hint">Added <time dateTime={new Date(passkey.createdAt).toISOString()}>
              {passkeyDate.format(new Date(passkey.createdAt))}</time></p>
          </div>
          <div className="security-actions">
            <button type="button" className="secondary" aria-label={`Rename ${label}`} disabled={disabled || Boolean(change)}
              onClick={() => select({ kind: "rename", passkey })}>Rename</button>
            <button type="button" className="secondary" aria-label={`Remove ${label}`} disabled={disabled || Boolean(change)}
              onClick={() => select({ kind: "remove", passkey })}>Remove</button>
          </div>
        </li>;
      })}
    </ul>}
    {change && <form className="security-confirm channel-form" onSubmit={(event) => void save(event)}>
      {change.kind === "remove" ? <p>Remove <strong>{change.passkey.name || "this passkey"}</strong> from your Eldstad account?</p> : <>
        <label htmlFor={nameId}>{change.kind === "add" ? "Passkey name (optional)" : "Passkey name"}</label>
        <input value={name} id={nameId} type="text" maxLength={80} required={change.kind === "rename"} autoFocus
          readOnly={disabled} onChange={(event) => setName(event.currentTarget.value)} />
      </>}
      <div className="security-actions">
        <button type="submit" className="primary" disabled={disabled || change.kind === "rename" && !name.trim()}>
          {pending ? change.kind === "add" ? "Waiting for your device…" : "Saving…"
            : change.kind === "add" ? "Create passkey" : change.kind === "rename" ? "Save name" : "Remove passkey"}
        </button>
        <button type="button" className="secondary" disabled={disabled} onClick={() => {
          setNotice(undefined);
          finish();
        }}>Cancel</button>
      </div>
      {notice?.error && <p className="form-error" role="alert">{notice.text}</p>}
    </form>}
  </section>;
}
