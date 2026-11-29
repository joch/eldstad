import { useEffect, useRef, useState } from "react";
import { workspaceSignupChallengeAction } from "@eldstad/protocol";

type Turnstile = {
  render: (element: HTMLElement, options: {
    sitekey: string;
    action: string;
    size: "normal" | "compact";
    callback: (token: string) => void;
    "expired-callback": () => void;
    "error-callback": () => void;
  }) => string | undefined;
  remove: (id: string) => void;
};

let scriptLoad: Promise<Turnstile> | undefined;

function loadWidget() {
  scriptLoad ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    const timeout = window.setTimeout(fail, 10_000);
    function fail() {
      window.clearTimeout(timeout);
      script.remove();
      reject(new Error("Could not load signup verification."));
    }
    script.addEventListener("error", fail, { once: true });
    script.addEventListener("load", () => {
      const widget = (window as Window & { turnstile?: Turnstile }).turnstile;
      if (!widget) return fail();
      window.clearTimeout(timeout);
      resolve(widget);
    }, { once: true });
    document.head.append(script);
  }).catch((error: unknown) => {
    scriptLoad = undefined;
    throw error;
  });
  return scriptLoad;
}

export function SignupChallenge({ siteKey, onToken }: { siteKey: string; onToken: (token: string | undefined) => void }) {
  const container = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    let active = true;
    let widget: Turnstile | undefined;
    let widgetId: string | undefined;
    const fail = () => {
      if (!active) return;
      onToken(undefined);
      setStatus("failed");
    };
    void loadWidget().then((turnstile) => {
      if (!active || !container.current) return;
      widget = turnstile;
      setStatus("ready");
      widgetId = turnstile.render(container.current, {
        sitekey: siteKey,
        action: workspaceSignupChallengeAction,
        size: container.current.clientWidth < 300 ? "compact" : "normal",
        callback: (token) => { if (active) onToken(token); },
        "expired-callback": () => { if (active) onToken(undefined); },
        "error-callback": fail,
      });
      if (widgetId === undefined) fail();
    }).catch(fail);
    return () => {
      active = false;
      if (widgetId !== undefined) widget?.remove(widgetId);
    };
  }, [attempt, onToken, siteKey]);

  return <div>
    <div ref={container} aria-label="Signup verification" />
    {status === "loading" && <p className="input-hint" role="status">Loading signup verification…</p>}
    {status === "failed" && <>
      <p className="form-error" role="alert">Could not load signup verification.</p>
      <button type="button" className="secondary" onClick={() => {
        setStatus("loading");
        setAttempt((value) => value + 1);
      }}>Retry verification</button>
    </>}
  </div>;
}
