import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatUser } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { CompanySso, CompanySsoResult } from "./api";
import { Brand } from "./chat";
import { CommunityJoinLinks, useCommunityJoinPage } from "./community-join";
import { CompanySsoAction } from "./company-sso";
import { GoogleAction } from "./google-auth";
import { clearMentionPushOnSignOut } from "./mention-notifications";
import { SignupChallenge } from "./signup-challenge";
import { useWorkspacePushRelay, WorkspacePushRelayControls } from "./workspace-push-relay";

type OnboardingMode = { kind: "setup" } | { kind: "join" | "verified"; token: string };

export function WorkspaceSignupRequest({ inviteToken, allowEmail, googleSignIn, googleError, companySso, ssoResult, challengeSiteKey }: {
  inviteToken?: string;
  allowEmail: boolean;
  googleSignIn: boolean;
  googleError?: string;
  companySso?: CompanySso;
  ssoResult?: CompanySsoResult;
  challengeSiteKey?: string;
}) {
  const submitting = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const emailField = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [googlePending, setGooglePending] = useState(false);
  const [ssoPending, setSsoPending] = useState(false);
  const [error, setError] = useState("");
  const [challengeToken, setChallengeToken] = useState<string>();
  const [challengeAttempt, setChallengeAttempt] = useState(0);
  const { loading, page } = useCommunityJoinPage(inviteToken);
  const canUseEmail = allowEmail && !companySso?.required;
  const canUseGoogle = googleSignIn && !companySso?.required;
  const busy = pending || googlePending || ssoPending;
  const needsChallenge = Boolean(challengeSiteKey && !challengeToken);

  const resetChallenge = useCallback(() => {
    setChallengeToken(undefined);
    setChallengeAttempt((value) => value + 1);
  }, []);
  const googlePendingChanged = useCallback((value: boolean) => {
    setGooglePending(value);
    if (!value) resetChallenge();
  }, [resetChallenge]);
  const ssoPendingChanged = useCallback((value: boolean) => {
    setSsoPending(value);
    if (!value) resetChallenge();
  }, [resetChallenge]);

  useEffect(() => {
    if (sent) title.current?.focus();
  }, [sent]);

  async function requestLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || busy || needsChallenge) return;
    const address = email.trim();
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await api.requestWorkspaceSignup({ email: address, inviteToken, challengeToken });
      setEmail(address);
      setSent(true);
    } catch (cause) {
      setError(messageForError(cause, "Could not request a verification link. Try again."));
    } finally {
      resetChallenge();
      submitting.current = false;
      setPending(false);
    }
  }

  if (loading) return <main className="gate"><p role="status">Opening workspace…</p></main>;

  return <main className="gate">
    <div className="sign-in workspace-onboarding">
      <Brand />
      <div className="gate-heading">
        <h1 ref={title} tabIndex={-1}>{sent ? "Check your email" : page ? `Join ${page.name}` : "Join workspace"}</h1>
        {sent ? <p>If this address can join, we’ll send a verification link to <strong>{email}</strong>.</p>
          : <p>{companySso?.required ? "Use your company account to join this workspace."
            : inviteToken ? "You’ve been invited. Verify your email to accept the invitation."
            : "Create your account with a verified email address."}</p>}
      </div>
      <CommunityJoinLinks page={page} />
      {sent ? <button type="button" className="secondary" onClick={() => {
        setSent(false);
        requestAnimationFrame(() => emailField.current?.focus());
      }}>Change email</button> : <>
        {challengeSiteKey && <SignupChallenge key={challengeAttempt} siteKey={challengeSiteKey} onToken={setChallengeToken} />}
        {companySso && <CompanySsoAction intent="join" token={inviteToken} challengeToken={challengeToken}
          name={companySso.name} result={ssoResult} primary={!canUseEmail && !canUseGoogle}
          disabled={pending || googlePending || needsChallenge} onPendingChange={ssoPendingChanged} />}
        {canUseGoogle && <GoogleAction intent="join" token={inviteToken} challengeToken={challengeToken} callbackError={googleError} alternate={canUseEmail}
          disabled={pending || ssoPending || needsChallenge} onPendingChange={googlePendingChanged} />}
        {companySso && canUseEmail && !canUseGoogle && <div className="google-action-divider" aria-hidden="true">or</div>}
        {canUseEmail && <form onSubmit={(event) => void requestLink(event)}>
          <label htmlFor="workspace-signup-email">Email</label>
          <input id="workspace-signup-email" ref={emailField} type="email" autoComplete="email"
            maxLength={254} required readOnly={busy} value={email} onChange={(event) => setEmail(event.target.value)} />
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={busy || needsChallenge}>{pending ? "Requesting link…" : "Send verification link"}</button>
        </form>}
      </>}
      <a className="gate-link" href="/">Already a member? Sign in</a>
    </div>
  </main>;
}

export function WorkspaceOnboarding({ mode, passwordSignIn = true, googleSignIn, googleError, companySso, ssoResult, onCreated }: {
  mode: OnboardingMode;
  passwordSignIn?: boolean;
  googleSignIn?: boolean;
  googleError?: string;
  companySso?: CompanySso;
  ssoResult?: CompanySsoResult;
  onCreated: (email: string, password: string) => Promise<void>;
}) {
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [googlePending, setGooglePending] = useState(false);
  const [ssoPending, setSsoPending] = useState(false);
  const [error, setError] = useState("");
  const [setupFinished, setSetupFinished] = useState(false);
  const setup = mode.kind === "setup";
  const verified = mode.kind === "verified";
  const { loading, page } = useCommunityJoinPage(mode.kind === "setup" ? undefined : mode.token, !setup);
  const canUsePassword = setup || (passwordSignIn && !companySso?.required);
  const canUseGoogle = googleSignIn && !companySso?.required;
  const busy = pending || googlePending || ssoPending;

  async function createAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || busy || !canUsePassword) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    let email = String(fields.get("email") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    const token = mode.kind === "setup" ? String(fields.get("token") ?? "").trim() : mode.token;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      if (setup) {
        await api.setupWorkspace({ workspaceName: String(fields.get("workspaceName") ?? "").trim(), name, email, password, token });
      } else if (verified) {
        ({ email } = await api.completeWorkspaceSignup({ token, name, password }));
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

  if (loading) return <main className="gate"><p role="status">Opening workspace…</p></main>;

  return (
    <main className="gate">
      <div className="sign-in workspace-onboarding">
        <Brand />
        <div className="gate-heading">
          <h1>{setup ? "Create your workspace" : verified ? "Finish creating your account" : page ? `Join ${page.name}` : "Join workspace"}</h1>
          <p>{setup ? "Set up the first owner account."
            : verified ? canUsePassword ? `Choose a name and password to join ${page?.name ?? "the workspace"}.`
              : "This sign-up link is unavailable. Reopen your invitation or ask a workspace owner for a new link."
            : canUsePassword || canUseGoogle || companySso ? "Use the email address your invitation was created for."
              : "Ask a workspace owner how to join."}</p>
        </div>
        <CommunityJoinLinks page={page} />
        {companySso && mode.kind === "join" && <CompanySsoAction intent="join" token={mode.token} name={companySso.name}
          result={ssoResult} primary={!canUsePassword} disabled={pending || googlePending} onPendingChange={setSsoPending} />}
        {canUseGoogle && mode.kind === "join" && <GoogleAction intent="join" token={mode.token} callbackError={googleError}
          alternate={canUsePassword} disabled={pending || ssoPending} onPendingChange={setGooglePending} />}
        {companySso && mode.kind === "join" && canUsePassword && !canUseGoogle &&
          <div className="google-action-divider" aria-hidden="true">or</div>}
        {canUsePassword && <form onSubmit={(event) => void createAccount(event)}>
          {setup && <>
            <label htmlFor="workspace-name">Workspace name</label>
            <input id="workspace-name" name="workspaceName" autoComplete="organization" maxLength={80} required />
          </>}
          <label htmlFor="workspace-account-name">{verified ? "Display name" : "Your name"}</label>
          <input id="workspace-account-name" name="name" autoComplete="name" maxLength={80} required />
          {!verified && <>
            <label htmlFor="workspace-account-email">Email</label>
            <input id="workspace-account-email" name="email" type="email" autoComplete="username" maxLength={254} required />
          </>}
          <label htmlFor="workspace-account-password">Password</label>
          <input id="workspace-account-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128}
            aria-describedby="workspace-password-hint" required />
          <p className="input-hint sign-in-password-hint" id="workspace-password-hint">Use at least 12 characters.</p>
          {setup && <>
            <label htmlFor="workspace-token">Setup token</label>
            <input id="workspace-token" name="token" type="password" autoComplete="off" maxLength={256} required />
          </>}
          {error && <p role="alert" className="form-error">{error}</p>}
          <button className="primary" disabled={busy || setupFinished}>
            {setup ? pending ? "Creating workspace…" : "Create workspace"
              : verified ? pending ? "Creating account…" : "Create account" : pending ? "Joining…" : "Join workspace"}
          </button>
        </form>}
        {(!setup || setupFinished) && <a className="gate-link" href="/">Go to sign in</a>}
      </div>
    </main>
  );
}

export function WorkspacePushRelayOnboarding({ onContinue, onSessionExpired }: {
  onContinue: () => void;
  onSessionExpired: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const relay = useWorkspacePushRelay(true, onSessionExpired);
  const connectedOrRequested = relay.status === "connected" || relay.status === "pending" || Boolean(relay.dashboardUrl);

  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    if (relay.status === "unavailable") onContinue();
  }, [relay.status, onContinue]);

  return <main className="gate">
    <div className="sign-in workspace-onboarding">
      <Brand />
      <h1 ref={title} tabIndex={-1}>App notifications</h1>
      <WorkspacePushRelayControls relay={relay} />
      <button type="button" className="secondary" onClick={onContinue}>
        {connectedOrRequested ? "Continue to workspace" : "Skip for now"}
      </button>
    </div>
  </main>;
}

export function InvitationGate({ user, onSignOut, signup = false }: {
  user?: Pick<ChatUser, "id" | "email">;
  onSignOut: () => void;
  signup?: boolean;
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
          <h1>{signedInEmail ? "Join workspace" : signup ? "Sign-up unavailable" : "Invitation unavailable"}</h1>
          <p>{signedInEmail ? <>You’re signed in as <strong>{signedInEmail}</strong>. {signup
            ? "Sign out to create another account." : "Sign out to accept this invitation."}</> : signup
            ? "Ask a workspace owner or admin for an invitation." : "Open the invitation link shared by your workspace owner."}</p>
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
