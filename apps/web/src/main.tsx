import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type { ChatUser } from "@eldstad/protocol";
import { api, messageForError } from "./api";
import { Brand, Chat } from "./chat";
import "./styles.css";

function SignIn({ demo, onSuccess }: { demo: boolean; onSuccess: (user: ChatUser) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function signIn(email: string, password: string) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await api.signIn(email, password);
      const { user } = await api.session();
      if (!user) throw new Error("Session unavailable");
      onSuccess(user);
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
        <form onSubmit={submit}>
          <label htmlFor="email">Email</label>
          <input id="email" name="email" type="email" autoComplete="username" required />
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</button>
        </form>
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
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.session(controller.signal).then(({ user: currentUser, demo: isDemo }) => {
      if (controller.signal.aborted) return;
      setUser(currentUser);
      setDemo(isDemo);
      setStatus("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setStatus("failed");
    });
    return () => controller.abort();
  }, [attempt]);

  const signedOut = useCallback(() => setUser(null), []);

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
  return user ? <Chat key={user.id} user={user} onSignOut={signedOut} /> : <SignIn demo={demo} onSuccess={setUser} />;
}

createRoot(document.getElementById("root")!).render(<App />);
