import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError } from "./api";
import { Brand } from "./chat";

export function PasswordRecovery({ token }: { token?: string | null }) {
  return (
    <main className="gate">
      <div className="sign-in">
        <Brand />
        {token === undefined ? <RequestResetLink /> : <ChoosePassword token={token} />}
      </div>
    </main>
  );
}

function RequestResetLink() {
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<"loading" | "available" | "unavailable" | "failed" | "sent">("loading");
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api.session(controller.signal).then(({ passwordResetByEmail }) => {
      if (!controller.signal.aborted) setStatus(passwordResetByEmail === true ? "available" : "unavailable");
    }).catch(() => {
      if (!controller.signal.aborted) setStatus("failed");
    });
    return () => controller.abort();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;

    const fields = new FormData(event.currentTarget);
    const email = String(fields.get("email") ?? "").trim();
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await api.requestPasswordReset(email);
      setStatus("sent");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 429) setError("Too many requests. Try again later.");
      else setError("Could not request a password reset link. Try again.");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <div className="gate-heading">
        <h1>{status === "sent" ? "Check your email" : "Reset your password"}</h1>
        {status === "loading" && <p role="status">Checking reset options…</p>}
        {status === "sent" && <p role="status">If you have an account with that email address, you’ll receive a password reset link.</p>}
        {status === "unavailable" && <p>Ask your workspace operator for a password reset link.</p>}
        {status === "failed" && <p role="alert">Could not check whether email reset is available. Ask your workspace operator for a password reset link.</p>}
      </div>
      {status === "available" && (
        <form method="post" onSubmit={(event) => void submit(event)}>
          <label htmlFor="reset-email">Email</label>
          <input id="reset-email" name="email" type="email" autoComplete="email" maxLength={254} readOnly={pending} required />
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={pending}>{pending ? "Requesting link…" : "Email me a reset link"}</button>
        </form>
      )}
      <a className="gate-link" href="/">Back to Eldstad</a>
    </>
  );
}

function ChoosePassword({ token }: { token: string | null }) {
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<"ready" | "unavailable" | "complete">(token === null ? "unavailable" : "ready");
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || submitting.current) return;

    const fields = new FormData(event.currentTarget);
    const password = String(fields.get("password") ?? "");
    if ([...password].length < 12 || password.length > 128) {
      setError("Use a password with 12 to 128 characters.");
      return;
    }
    if (password !== fields.get("confirmation")) {
      setError("The passwords don’t match.");
      return;
    }

    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await api.resetPassword(token, password);
      setStatus("complete");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 400) setStatus("unavailable");
      else setError("Could not reset your password. Try again.");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <div className="gate-heading">
        <h1>{status === "complete" ? "Password updated" : "Reset your password"}</h1>
        {status === "complete" && <p role="status">Sign in with your new password.</p>}
        {status === "unavailable" && <p role="alert">This link is unavailable. It may have expired or already been used.</p>}
      </div>
      {token && status === "ready" && (
        <form method="post" onSubmit={(event) => void submit(event)}>
          <label htmlFor="reset-password">New password</label>
          <input id="reset-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128}
            aria-describedby="reset-password-hint" readOnly={pending} required />
          <p className="input-hint sign-in-password-hint" id="reset-password-hint">Use at least 12 characters.</p>
          <label htmlFor="reset-confirmation">Confirm new password</label>
          <input id="reset-confirmation" name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={128}
            readOnly={pending} required />
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={pending}>{pending ? "Saving password…" : "Save new password"}</button>
        </form>
      )}
      {status === "unavailable" && <a className="gate-link" href="/reset-password">Get a new link</a>}
      <a className="gate-link" href="/">{status === "complete" ? "Continue to Eldstad" : "Back to Eldstad"}</a>
    </>
  );
}
