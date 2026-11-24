import { useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatUser } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { Brand } from "./chat";
import { clearMentionPushOnSignOut } from "./mention-notifications";

type OnboardingMode = { kind: "setup" } | { kind: "join"; token: string };

export function WorkspaceOnboarding({ mode, onCreated }: {
  mode: OnboardingMode;
  onCreated: (email: string, password: string) => Promise<void>;
}) {
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [setupFinished, setSetupFinished] = useState(false);
  const setup = mode.kind === "setup";

  async function createAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const email = String(fields.get("email") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    const token = mode.kind === "join" ? mode.token : String(fields.get("token") ?? "").trim();
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      if (setup) {
        await api.setupWorkspace({ workspaceName: String(fields.get("workspaceName") ?? "").trim(), name, email, password, token });
      } else {
        await api.joinWorkspace({ name, email, password, token });
      }
      await onCreated(email, password);
    } catch (cause) {
      if (setup && cause instanceof ApiError && cause.status === 409) setSetupFinished(true);
      setError(messageForError(cause, setup ? "Could not create the workspace. Try again." : "Could not join the workspace. Try again."));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <main className="gate">
      <div className="sign-in workspace-onboarding">
        <Brand />
        <div className="gate-heading">
          <h1>{setup ? "Create your workspace" : "Join workspace"}</h1>
          <p>{setup ? "Set up the first owner account." : "Use the email address your invitation was created for."}</p>
        </div>
        <form onSubmit={(event) => void createAccount(event)}>
          {setup && <>
            <label htmlFor="workspace-name">Workspace name</label>
            <input id="workspace-name" name="workspaceName" autoComplete="organization" maxLength={80} required />
          </>}
          <label htmlFor="workspace-account-name">Your name</label>
          <input id="workspace-account-name" name="name" autoComplete="name" maxLength={80} required />
          <label htmlFor="workspace-account-email">Email</label>
          <input id="workspace-account-email" name="email" type="email" autoComplete="username" maxLength={254} required />
          <label htmlFor="workspace-account-password">Password</label>
          <input id="workspace-account-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128}
            aria-describedby="workspace-password-hint" required />
          <p className="input-hint sign-in-password-hint" id="workspace-password-hint">Use at least 12 characters.</p>
          {setup && <>
            <label htmlFor="workspace-token">Setup token</label>
            <input id="workspace-token" name="token" type="password" autoComplete="off" maxLength={256} required />
          </>}
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={pending || setupFinished}>
            {setup ? pending ? "Creating workspace…" : "Create workspace" : pending ? "Joining…" : "Join workspace"}
          </button>
        </form>
        {(!setup || setupFinished) && <a className="gate-link" href="/">Go to sign in</a>}
      </div>
    </main>
  );
}

export function InvitationGate({ user, onSignOut }: {
  user?: Pick<ChatUser, "id" | "email">;
  onSignOut: () => void;
}) {
  const signedInEmail = user?.email;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      if (user) await clearMentionPushOnSignOut(user.id);
      await api.signOut();
      onSignOut();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSignOut();
      else setError(messageForError(cause, "Could not sign out. Try again."));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="gate">
      <div className="sign-in workspace-onboarding">
        <Brand />
        <div className="gate-heading">
          <h1>{signedInEmail ? "Join workspace" : "Invitation unavailable"}</h1>
          <p>{signedInEmail ? <>You’re signed in as <strong>{signedInEmail}</strong>. Sign out to accept this invitation.</>
            : "Open the invitation link shared by your workspace owner."}</p>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {signedInEmail && <button type="button" className="primary" disabled={pending} onClick={() => void signOut()}>
          {pending ? "Signing out…" : "Sign out to continue"}
        </button>}
        <a className="gate-link" href="/">{signedInEmail ? "Back to workspace" : "Go to sign in"}</a>
      </div>
    </main>
  );
}
