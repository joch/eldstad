import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type { ChatUser } from "@eldstad/protocol";
import { api, messageForError } from "./api";
import { initializeAppearance } from "./appearance";
import { Brand, Chat } from "./chat";
import { ShareInviteLink } from "./channel-sharing";
import { PasswordRecovery } from "./password-recovery";
import { InvitationGate, WorkspaceOnboarding } from "./workspace-onboarding";
import "./styles.css";

async function authenticate(email: string, password: string): Promise<ChatUser> {
  await api.signIn(email, password);
  const { user } = await api.session();
  if (!user) throw new Error("Session unavailable");
  return user;
}

function currentInvite(): string | null | undefined {
  if (!/^\/join\/?$/.test(window.location.pathname)) return undefined;
  const token = window.location.hash.slice(1);
  return /^[a-z\d_-]{1,256}$/i.test(token) ? token : null;
}

function openNotificationMessage(event: MessageEvent<{ type?: unknown; path?: unknown } | null>) {
  const { data, source } = event;
  if (!source || !("scriptURL" in source) || source.scriptURL !== new URL("/sw.js", window.location.origin).href
    || data?.type !== "open-notification-message" || typeof data.path !== "string"
    || !/^\/messages\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(data.path)) return;

  const path = data.path.toLowerCase();
  if (window.location.pathname + window.location.search + window.location.hash !== path) {
    window.history.pushState(null, "", path);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
  event.ports[0]?.postMessage(true);
}

function SharedChannelInvite() {
  const url = new URL(window.location.href);
  const valid = /^#[a-z\d_-]{43}$/i.test(url.hash);
  return (
    <main className="gate">
      <div className="sign-in share-invite">
        <Brand />
        <h1>Shared channel invite</h1>
        {valid ? <>
          <p className="input-hint">Copy this link. Open your own Eldstad workspace and use the <strong>+</strong> beside <strong>Shared channels</strong> to paste it.</p>
          <ShareInviteLink url={`${url.origin}/share${url.hash}`} />
        </> : <p role="alert">Ask the channel owner for a new invite link.</p>}
      </div>
    </main>
  );
}

function SignIn({ demo, notice, onSuccess }: { demo: boolean; notice: string; onSuccess: (user: ChatUser) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function signIn(email: string, password: string) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      onSuccess(await authenticate(email, password));
    } catch (cause) {
      setError(messageForError(cause, "Could not sign in. Check your connection and try again."));
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void signIn(String(fields.get("email") ?? "").trim(), String(fields.get("password") ?? ""));
  }

  return (
    <main className="gate">
      <div className="sign-in">
        <Brand />
        <h1>Sign in</h1>
        {notice && <p className="input-hint" role="status">{notice}</p>}
        <form onSubmit={submit}>
          <label htmlFor="email">Email</label>
          <input id="email" name="email" type="email" autoComplete="username" required />
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</button>
        </form>
        {!demo && <a className="gate-link" href="/reset-password">Forgot password?</a>}
        {demo && (
          <div className="demo-sign-in" role="group" aria-label="Demo accounts">
            <p>Demo accounts</p>
            <button type="button" className="secondary" disabled={pending} onClick={() => void signIn("johnny@example.test", "eldstad-demo-password")}>Try as Johnny</button>
            <button type="button" className="secondary" disabled={pending} onClick={() => void signIn("nora@example.test", "eldstad-demo-password")}>Try as Nora</button>
          </div>
        )}
      </div>
    </main>
  );
}

function App() {
  const [user, setUser] = useState<ChatUser | null>(null);
  const [demo, setDemo] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [invite, setInvite] = useState(currentInvite);
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.session(controller.signal).then(({ user: currentUser, demo: isDemo, setupRequired: needsSetup }) => {
      if (controller.signal.aborted) return;
      setUser(currentUser);
      setDemo(isDemo);
      setSetupRequired(needsSetup);
      setStatus("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setStatus("failed");
    });
    return () => controller.abort();
  }, [attempt]);

  const signedOut = useCallback(() => {
    setUser(null);
    setNotice("");
  }, []);

  async function accountCreated(email: string, password: string) {
    try {
      setUser(await authenticate(email, password));
    } catch {
      setNotice("Your account is ready. Sign in to continue.");
    }
    window.history.replaceState(null, "", "/");
    setSetupRequired(false);
    setInvite(undefined);
  }

  if (status === "loading") return <main className="gate"><p role="status">Opening Eldstad…</p></main>;
  if (status === "failed") {
    return (
      <main className="gate">
        <div className="sign-in">
          <Brand />
          <p role="alert">Could not connect to Eldstad.</p>
          <button className="secondary" type="button" onClick={() => {
            setStatus("loading");
            setAttempt((previous) => previous + 1);
          }}>Try again</button>
        </div>
      </main>
    );
  }
  if (invite === null) return <InvitationGate onSignOut={signedOut} />;
  if (invite) {
    if (user) return <InvitationGate user={user} onSignOut={signedOut} />;
    return <WorkspaceOnboarding mode={{ kind: "join", token: invite }} onCreated={accountCreated} />;
  }
  if (user) return <Chat key={user.id} user={user} onProfileUpdated={setUser} onSignOut={signedOut} />;
  if (setupRequired) return <WorkspaceOnboarding mode={{ kind: "setup" }} onCreated={accountCreated} />;
  return <SignIn demo={demo} notice={notice} onSuccess={setUser} />;
}

initializeAppearance();
const root = createRoot(document.getElementById("root")!);
const path = window.location.pathname;
if (/^\/reset-password\/?$/.test(path)) {
  let linkRevision = 0;
  const renderRecovery = () => {
    const { hash } = window.location;
    if (hash) window.history.replaceState(window.history.state, "", path);
    const token = !hash ? undefined : /^#[a-z\d_-]{43}$/i.test(hash) ? hash.slice(1) : null;
    root.render(<PasswordRecovery key={linkRevision++} token={token} />);
  };
  renderRecovery();
  window.addEventListener("hashchange", () => {
    if (window.location.hash) renderRecovery();
  });
} else {
  root.render(/^\/share\/?$/.test(path) ? <SharedChannelInvite /> : <App />);
}

if ("serviceWorker" in navigator) {
  if (!/^\/(?:reset-password|join|share)\/?$/.test(path)) {
    navigator.serviceWorker.addEventListener("message", openNotificationMessage);
  }
  void navigator.serviceWorker.register("/sw.js").catch(() => {
    // The web app still works in browsers that block service worker registration.
  });
}
