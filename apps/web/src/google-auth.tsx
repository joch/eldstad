import { useEffect, useRef, useState } from "react";
import { api, ApiError, messageForError } from "./api";
import { continueInBrowser, googleBrowser } from "./native-google";
import type { GoogleAuthInput } from "./api";

type GoogleIntent = GoogleAuthInput["intent"];

function googleErrorMessage(error: string | undefined, intent: GoogleIntent) {
  if (!error) return "";
  if (error === "link_required") {
    return "Couldn’t continue with Google. Try another sign-in method or ask a workspace admin for an invitation.";
  }
  if (error === "email_mismatch") return intent === "link"
    ? "Choose a Google account with the same email address as your Eldstad account."
    : "Choose the Google account for the email address on your invitation.";
  if (error === "email_unverified") return "Choose a Google account that can verify this email address.";
  if (error === "domain_not_allowed") return "Use an email address from an approved domain, or ask for an email invitation.";
  if (error === "join_unavailable") return "This signup or invitation is unavailable. Ask a workspace admin for a new invite.";
  return intent === "link" ? "Could not connect Google. Try again." : "Could not continue with Google. Try again.";
}

export function GoogleAction({ intent, token, challengeToken, callbackError, disabled, alternate, onPendingChange, onSessionExpired }: {
  intent: GoogleIntent;
  token?: string;
  challengeToken?: string;
  callbackError?: string;
  disabled?: boolean;
  alternate?: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired?: () => void;
}) {
  const request = useRef<AbortController>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(() => googleErrorMessage(callbackError, intent));

  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (!event.persisted || !request.current) return;
      request.current.abort();
      request.current = null;
      setPending(false);
      onPendingChange(false);
    }
    window.addEventListener("pageshow", restore);
    return () => {
      request.current?.abort();
      window.removeEventListener("pageshow", restore);
    };
  }, [onPendingChange]);

  async function start() {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    onPendingChange(true);
    setError("");
    try {
      const location = new URL(window.location.href);
      if (intent === "link") location.searchParams.set("settings", "security");
      location.searchParams.delete("googleError");
      const input = intent === "join" ? { intent, token, challengeToken } : {
        intent, returnTo: location.pathname + location.search,
      };
      const browser = googleBrowser();
      const result = browser ? await continueInBrowser(browser, controller.signal,
        (native) => api.startGoogle({ ...input, native }, controller.signal),
        (proof) => api.exchangeGoogle(proof, controller.signal)) : await api.startGoogle(input, controller.signal);
      controller.signal.throwIfAborted();
      if ("error" in result) {
        setError(result.error === "cancelled" ? "" : googleErrorMessage(result.error, intent));
        request.current = null;
        setPending(false);
        onPendingChange(false);
        return;
      }
      window.location.assign(result.url);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (intent === "link" && cause instanceof ApiError && cause.status === 401) onSessionExpired?.();
      else setError(messageForError(cause, googleErrorMessage("1", intent)));
      request.current = null;
      setPending(false);
      onPendingChange(false);
    }
  }

  return <div className="google-action">
    <button type="button" className={intent === "signin" ? "primary" : "secondary"} disabled={pending || disabled} onClick={() => void start()}>
      {pending ? "Opening Google…" : intent === "link" ? "Connect Google" : "Continue with Google"}
    </button>
    {error && <p className="form-error" role="alert">{error}</p>}
    {alternate && <div className="google-action-divider" aria-hidden="true">or</div>}
  </div>;
}

export function GoogleSecurity({ email, disabled, callbackError, onPendingChange, onSessionExpired }: {
  email: string;
  disabled: boolean;
  callbackError?: string;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const [status, setStatus] = useState<{ available: boolean; linked: boolean }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.googleStatus(controller.signal).then((result) => {
      if (!controller.signal.aborted) setStatus(result);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load your sign-in methods."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  return <section className="security-sign-in" aria-label="Sign-in methods">
    <h4>Google</h4>
    {error ? <>
      <p className="form-error" role="alert">{error}</p>
      <button className="secondary" type="button" disabled={disabled} onClick={() => {
        setError("");
        setAttempt((value) => value + 1);
      }}>Try again</button>
    </> : !status ? <p className="input-hint" role="status">Checking your sign-in methods…</p>
      : status.linked ? <p className="input-hint">Connected as <strong>{email}</strong></p>
        : status.available ? <>
          <p className="input-hint">Use your Google account to sign in to Eldstad.</p>
          <GoogleAction intent="link" disabled={disabled} callbackError={callbackError} onPendingChange={onPendingChange}
            onSessionExpired={onSessionExpired} />
        </> : <p className="input-hint">Google sign-in is unavailable for this workspace.</p>}
  </section>;
}
