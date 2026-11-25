import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, messageForError } from "./api";

export function PasswordSecondFactor({ onBack, onVerified }: {
  onBack: () => void;
  onVerified: () => Promise<void>;
}) {
  const submitting = useRef(false);
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [verified, setVerified] = useState(false);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState("");

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || expired) return;
    submitting.current = true;
    setPending(true);
    setError("");
    let accepted = verified;
    try {
      if (!accepted) {
        await api.verifyTwoFactor(code.trim(), recovery);
        accepted = true;
        setVerified(true);
        setCode("");
      }
      await onVerified();
    } catch (cause) {
      if (accepted) {
        setError("Your code was accepted. Retry opening your workspace, or return to sign in.");
        return;
      }
      const errorCode = cause instanceof ApiError ? cause.code : undefined;
      const shouldRestart = errorCode === "INVALID_TWO_FACTOR_COOKIE" || errorCode === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE";
      setExpired(shouldRestart);
      setError(shouldRestart ? "Go back and enter your password to start again."
        : errorCode === "INVALID_CODE" ? "That code didn’t match. Try the current code from your authenticator."
        : errorCode === "INVALID_BACKUP_CODE" ? "That recovery code is invalid or has already been used."
        : messageForError(cause, "Could not verify your code. Try again."));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <>
    <div className="gate-heading">
      <h1>Two-factor verification</h1>
      <p>{verified ? "Opening your workspace…" : recovery ? "Enter one of the recovery codes you saved."
        : "Enter the six-digit code from your authenticator app."}</p>
    </div>
    <form onSubmit={(event) => void verify(event)}>
      {!verified && <>
        <label htmlFor="password-verification-code">{recovery ? "Recovery code" : "Authenticator code"}</label>
        <input key={String(recovery)} id="password-verification-code" value={code} onChange={(event) => setCode(event.currentTarget.value)}
          type="text" inputMode={recovery ? "text" : "numeric"} autoComplete={recovery ? "off" : "one-time-code"}
          autoCapitalize="none" spellCheck={false} maxLength={recovery ? 64 : 6} pattern={recovery ? undefined : "[0-9]{6}"}
          required autoFocus readOnly={pending || expired} />
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" disabled={pending || expired}>{verified ? pending ? "Opening…" : "Open workspace"
        : pending ? "Verifying…" : "Verify and sign in"}</button>
    </form>
    <div className="sign-in-method-links">
      {!expired && !verified && <button className="text-button" type="button" disabled={pending} onClick={() => {
        setRecovery(!recovery);
        setCode("");
        setError("");
      }}>{recovery ? "Use an authenticator code" : "Use a recovery code"}</button>}
      <button className="text-button" type="button" disabled={pending} onClick={onBack}>Back to sign in</button>
    </div>
  </>;
}
