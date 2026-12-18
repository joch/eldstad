import { useEffect, useRef, useState } from "react";
import { api, ApiError, messageForError } from "./api";
import type { CompanySsoInput, CompanySsoResult } from "./api";

type Intent = CompanySsoInput["intent"];

const startError: Record<Intent, string> = {
  signin: "Could not start company sign-in. Try again.",
  link: "Could not connect your company account. Try again.",
  test: "Could not start the connection test. Try again.",
  join: "Could not start company sign-in. Check your invitation and try again.",
};

export function CompanySsoAction({ intent, token, challengeToken, name, result, disabled, primary, onPendingChange, onSessionExpired }: {
  intent: Intent;
  token?: string;
  challengeToken?: string;
  name?: string;
  result?: CompanySsoResult;
  disabled?: boolean;
  primary?: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired?: () => void;
}) {
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(() => result === "domain_not_allowed"
    ? "Use an email address from an approved domain, or ask for an email invitation."
    : result !== "failed" ? "" : intent === "join"
    ? "Could not join with your company account. Check your invitation and try again."
    : "Company sign-in didn’t finish. Try again or ask your workspace owner for help.");
  const label = intent === "test" ? "Test connection" : intent === "link" ? "Connect company account" : intent === "signin"
    ? `Continue with ${name || "company SSO"}` : "Sign in with company SSO";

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
      window.removeEventListener("pageshow", restore);
      if (!request.current) return;
      request.current.abort();
      request.current = null;
      onPendingChange(false);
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
      location.searchParams.delete("settings");
      location.searchParams.delete("sso");
      const input: CompanySsoInput = intent === "join" ? { intent, token, challengeToken } : {
        intent, returnTo: location.pathname + location.search,
      };
      const { url } = await api.startCompanySso(input, controller.signal);
      controller.signal.throwIfAborted();
      window.location.assign(url);
    } catch (cause) {
      if (controller.signal.aborted) return;
      request.current = null;
      setPending(false);
      onPendingChange(false);
      if ((intent === "link" || intent === "test") && cause instanceof ApiError && cause.status === 401) onSessionExpired?.();
      else setError(messageForError(cause, startError[intent]));
    }
  }

  return <div className="sign-in-methods">
    <button type="button" className={intent === "signin" || primary ? "primary" : "secondary"} disabled={pending || disabled} onClick={() => void start()}>
      {pending ? "Opening sign-in…" : label}
    </button>
    {name && intent === "join" && <p className="input-hint company-sso-provider">{name}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

export function CompanySsoSecurity({ active, result, disabled, onPendingChange, onSessionExpired }: {
  active: boolean;
  result?: CompanySsoResult;
  disabled: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.companySsoStatus>>>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    api.companySsoStatus(controller.signal).then((value) => {
      if (controller.signal.aborted) return;
      setStatus(value);
      setError("");
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load your company sign-in details."));
    });
    return () => controller.abort();
  }, [active, attempt, onSessionExpired]);

  if (!status?.available && !error) return null;
  const name = status?.name;

  return <section className="security-section" aria-label="Company single sign-on">
    <div className="security-section-heading"><h4>Company SSO</h4></div>
    {error ? <>
      <p className="form-error" role="alert">{error}</p>
      <button type="button" className="secondary" disabled={disabled} onClick={() => {
        setError("");
        setAttempt((previous) => previous + 1);
      }}>Try again</button>
    </> : status?.linked ? <p className="input-hint" role={result === "linked" ? "status" : undefined}>
        {name ? <>Connected to <strong>{name}</strong>.</> : "Your company account is connected."}
      </p> : <>
        <p className="input-hint">Connect the {name ?? "company"} account that uses your Eldstad email.</p>
        <CompanySsoAction intent="link" result={result} disabled={disabled} onPendingChange={onPendingChange} onSessionExpired={onSessionExpired} />
      </>}
  </section>;
}
