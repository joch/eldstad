import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, messageForError } from "./api";
import type { TwoFactorSetup, TwoFactorStatus } from "./api";

type PasswordAction = "enable" | "replace" | "disable";
type Change = { kind: "password"; action: PasswordAction } | { kind: "confirm"; setup: TwoFactorSetup }
  | { kind: "codes"; codes: string[] };

const passwordActions: Record<PasswordAction, { label: string; description: string; error: string }> = {
  enable: { label: "Continue", description: "Enter your password to set up an authenticator app.", error: "Could not start setup." },
  replace: { label: "Replace recovery codes", description: "Replacing your recovery codes invalidates the previous set.", error: "Could not replace your recovery codes." },
  disable: { label: "Turn off two-factor authentication", description: "Your password will be enough to sign in after you turn this off.", error: "Could not turn off two-factor authentication." },
};

function SetupInstructions({ uri }: { uri: string }) {
  const [qr, setQr] = useState<string>();
  const [qrFailed, setQrFailed] = useState(false);
  const setupKey = new URL(uri).searchParams.get("secret");

  useEffect(() => {
    let active = true;
    import("qrcode").then(({ toDataURL }) => toDataURL(uri, { width: 180, margin: 3 })).then((value) => {
      if (active) setQr(value);
    }).catch(() => {
      if (active) setQrFailed(true);
    });
    return () => { active = false; };
  }, [uri]);

  return <div className="two-factor-setup">
    {qr ? <>
      <p>Scan this QR code with your authenticator app.</p>
      <img src={qr} width={180} height={180} alt="Authenticator setup QR code" />
    </> : !qrFailed && <p className="input-hint" role="status">Preparing QR code…</p>}
    {setupKey && (qrFailed ? <>
      <p>Enter this setup key in your authenticator app.</p>
      <code className="two-factor-key">{setupKey}</code>
    </> : <details>
      <summary>Enter a setup key instead</summary>
      <code className="two-factor-key">{setupKey}</code>
    </details>)}
  </div>;
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => { heading.current?.focus(); }, []);

  async function copyCodes() {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopyStatus("Recovery codes copied.");
    } catch {
      setCopyStatus("Select the codes and copy them manually.");
    }
  }

  return <div className="security-confirm">
    <h5 ref={heading} tabIndex={-1}>Save your recovery codes</h5>
    <p className="input-hint">Store these somewhere safe. Each works once in place of an authenticator code when you sign in with your password.</p>
    <ul className="two-factor-codes" aria-label="Recovery codes">
      {codes.map((code) => <li key={code}><code>{code}</code></li>)}
    </ul>
    <div className="security-actions">
      <button type="button" className="secondary" onClick={() => void copyCodes()}>Copy codes</button>
      <button type="button" className="primary" onClick={onDone}>I’ve saved these codes</button>
    </div>
    {copyStatus && <p className="input-hint" role="status">{copyStatus}</p>}
  </div>;
}

export function TwoFactorSettings({ disabled, onPendingChange, onSessionExpired }: {
  disabled: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const heading = useId();
  const passwordId = useId();
  const codeId = useId();
  const actionButton = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const [status, setStatus] = useState<TwoFactorStatus>();
  const [change, setChange] = useState<Change>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.twoFactorStatus(controller.signal).then((value) => {
      if (!controller.signal.aborted) setStatus(value);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setNotice({ error: true, text: messageForError(cause, "Could not load two-factor settings.") });
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function choose(action: PasswordAction) {
    setNotice(undefined);
    setChange({ kind: "password", action });
  }

  function finish() {
    setChange(undefined);
    setNotice(undefined);
    requestAnimationFrame(() => actionButton.current?.focus());
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!change || change.kind === "codes" || disabled || submitting.current) return;
    const fields = new FormData(event.currentTarget);
    submitting.current = true;
    setPending(true);
    onPendingChange(true);
    setNotice(undefined);
    try {
      if (change.kind === "confirm") {
        await api.confirmTwoFactorSetup(String(fields.get("code") ?? ""));
        setStatus({ available: true, enabled: true });
        setChange({ kind: "codes", codes: change.setup.backupCodes });
      } else {
        const password = String(fields.get("password") ?? "");
        switch (change.action) {
          case "enable":
            setChange({ kind: "confirm", setup: await api.enableTwoFactor(password) });
            break;
          case "replace":
            setChange({ kind: "codes", codes: (await api.replaceRecoveryCodes(password)).backupCodes });
            break;
          case "disable":
            await api.disableTwoFactor(password);
            setStatus({ available: true, enabled: false });
            finish();
            setNotice({ text: "Two-factor authentication turned off." });
            break;
        }
      }
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : undefined;
      if (code === "INVALID_CODE") setNotice({ error: true, text: "That code didn’t match. Enter the current code from your authenticator." });
      else if (code === "INVALID_PASSWORD") setNotice({ error: true, text: "That password didn’t match." });
      else if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setNotice({ error: true, text: messageForError(cause, change.kind === "confirm"
        ? "Could not verify your authenticator code." : passwordActions[change.action].error) });
    } finally {
      submitting.current = false;
      setPending(false);
      onPendingChange(false);
    }
  }

  if (status && !status.available) return null;
  return <section className="security-section" aria-labelledby={heading}>
    <div className="security-section-heading">
      <h4 id={heading}>Two-factor authentication</h4>
      {status && !status.enabled && !change && <button ref={actionButton} type="button" className="secondary" disabled={disabled}
        onClick={() => choose("enable")}>Set up</button>}
    </div>
    {!status && !notice && <p className="input-hint" role="status">Loading two-factor settings…</p>}
    {status && <p className="input-hint">{status.enabled ? "Your password sign-ins require an authenticator or recovery code."
      : "Use an authenticator app to protect password sign-ins."}</p>}
    {!change && notice && <p className={notice.error ? "form-error" : "members-notice"} role={notice.error ? "alert" : "status"}>{notice.text}</p>}
    {!status && notice?.error && <button type="button" className="secondary" disabled={disabled} onClick={() => {
      setNotice(undefined);
      setAttempt((value) => value + 1);
    }}>Try again</button>}
    {status?.enabled && !change && <div className="security-actions">
      <button ref={actionButton} type="button" className="secondary" disabled={disabled}
        onClick={() => choose("replace")}>Replace recovery codes</button>
      <button type="button" className="secondary" disabled={disabled} onClick={() => choose("disable")}>Turn off</button>
    </div>}
    {change?.kind === "codes" && <RecoveryCodes codes={change.codes} onDone={finish} />}
    {change?.kind === "password" && <form key={change.action} className="security-confirm channel-form" onSubmit={(event) => void submit(event)}>
      <p className="input-hint">{passwordActions[change.action].description}</p>
      <label htmlFor={passwordId}>Current password</label>
      <input id={passwordId} name="password" type="password" autoComplete="current-password" required autoFocus readOnly={disabled} />
      {notice?.error && <p className="form-error" role="alert">{notice.text}</p>}
      <div className="security-actions">
        <button type="submit" className="primary" disabled={disabled}>{pending ? "Working…" : passwordActions[change.action].label}</button>
        <button type="button" className="secondary" disabled={disabled} onClick={finish}>Cancel</button>
      </div>
    </form>}
    {change?.kind === "confirm" && <form className="security-confirm channel-form" onSubmit={(event) => void submit(event)}>
      <SetupInstructions uri={change.setup.totpURI} />
      <label htmlFor={codeId}>Authenticator code</label>
      <input id={codeId} name="code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
        pattern="[0-9]{6}" required autoFocus readOnly={disabled} />
      {notice?.error && <p className="form-error" role="alert">{notice.text}</p>}
      <div className="security-actions">
        <button type="submit" className="primary" disabled={disabled}>{pending ? "Verifying…" : "Verify and turn on"}</button>
        <button type="button" className="secondary" disabled={disabled} onClick={finish}>Cancel</button>
      </div>
    </form>}
  </section>;
}
