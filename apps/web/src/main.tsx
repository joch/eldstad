import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { communityPolicyPaths, type ChatUser } from "@eldstad/protocol";
import { watchSessionActivity } from "./session-activity";
import { api, ApiError, messageForError } from "./api";
import type { BrowserSession, CompanySso, CompanySsoResult } from "./api";
import { clearConversationCache } from "./conversation-cache";
import { AgentOAuthConsent } from "./agent-oauth-consent";
import { initializeAppearance } from "./appearance";
import { Brand, Chat } from "./chat";
import { moderationNotificationPath, openModerationEvent } from "./chat-navigation";
import { ShareInviteLink } from "./channel-sharing";
import { CompanySsoAction } from "./company-sso";
import { CommunityPolicyPage } from "./community-policy-page";
import { GoogleAction } from "./google-auth";
import { GuestChat } from "./guest-chat";
import { GuestInvitation } from "./guest-invites";
import { browserSupportsPasskeys, loadPasskeyAuth, requirePasskeyResult } from "./passkey-auth";
import { ProviderJoinConfirmation } from "./provider-join";
import { PasswordRecovery } from "./password-recovery";
import { PasswordSecondFactor } from "./password-second-factor";
import { initializeTimeFormat } from "./time-format";
import { InvitationGate, WorkspaceOnboarding, WorkspacePushRelayOnboarding, WorkspaceSignupRequest } from "./workspace-onboarding";
import "./styles.css";

async function signedInSession() {
  const session = await api.session();
  if (!session.user) throw new Error("Session unavailable");
  return { ...session, user: session.user };
}

type JoinPage = { kind: "open" } | { kind: "invalid" }
  | { kind: "email" | "shareable" | "verified" | "guest" | "guest-verified"; token: string };

function currentJoinPage(): JoinPage | undefined {
  const path = window.location.pathname;
  if (/^\/signup\/?$/.test(path)) return { kind: "open" };
  if (/^\/guest-join\/?$/.test(path)) {
    const token = window.location.hash.slice(1);
    const prefix = /^(eld_guest_|eld_guest_verify_)[A-Za-z0-9_-]{43}$/.exec(token)?.[1];
    return prefix ? { kind: prefix === "eld_guest_" ? "guest" : "guest-verified", token } : { kind: "invalid" };
  }
  if (!/^\/join\/?$/.test(path)) return undefined;
  const token = window.location.hash.slice(1);
  const prefix = /^(eld_inv_|eld_link_|eld_verify_)[A-Za-z0-9_-]{43}$/.exec(token)?.[1];
  switch (prefix) {
    case "eld_inv_": return { kind: "email", token };
    case "eld_link_": return { kind: "shareable", token };
    case "eld_verify_": return { kind: "verified", token };
    default: return { kind: "invalid" };
  }
}

function openNotification(event: MessageEvent<{ type?: unknown; path?: unknown } | null>) {
  const { data, source } = event;
  if (!source || !("scriptURL" in source) || source.scriptURL !== new URL("/sw.js", window.location.origin).href) return;
  if (data?.type === "open-notification-moderation" && data.path === moderationNotificationPath) {
    const opened = !window.dispatchEvent(new Event(openModerationEvent, { cancelable: true }));
    if (opened) event.ports[0]?.postMessage(true);
    return;
  }
  if (data?.type !== "open-notification-message" || typeof data.path !== "string"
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

function SignIn({ demo, openSignup, passwordSignIn, googleSignIn, passkeySignIn, googleError, companySso, ssoResult, notice, onSuccess }: {
  demo: boolean;
  openSignup: boolean;
  passwordSignIn: boolean;
  googleSignIn: boolean;
  passkeySignIn: boolean;
  googleError?: string;
  companySso?: CompanySso;
  ssoResult?: CompanySsoResult;
  notice: string;
  onSuccess: (user: ChatUser) => void;
}) {
  const [pending, setPending] = useState<"password" | "passkey">();
  const [googlePending, setGooglePending] = useState(false);
  const [ssoPending, setSsoPending] = useState(false);
  const [manualSignIn, setManualSignIn] = useState(false);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [error, setError] = useState<{ method: "password" | "passkey"; message: string }>();
  const [twoFactorRequired, setTwoFactorRequired] = useState(false);
  const usePasskey = passkeySignIn && browserSupportsPasskeys();
  const required = Boolean(companySso?.required);
  const quickDemo = demo && passwordSignIn && !companySso && !googleSignIn && !usePasskey;
  const showDemo = quickDemo && !manualSignIn;
  const showFallback = !showDemo && (!required || emergencyOpen);
  const showRecovery = showFallback && passwordSignIn;
  const hasFallbackOptions = required || passwordSignIn || passkeySignIn || googleSignIn;
  const disabled = Boolean(pending) || googlePending || ssoPending;

  useEffect(() => {
    if (usePasskey) void loadPasskeyAuth().catch(() => {});
  }, [usePasskey]);

  async function signIn(email: string, password: string) {
    if (disabled || !passwordSignIn) return;
    setPending("password");
    setError(undefined);
    try {
      const result = await api.signIn(email, password);
      if (result.twoFactorRedirect) {
        setTwoFactorRequired(true);
        return;
      }
      const { user } = await signedInSession();
      onSuccess(user);
    } catch (cause) {
      setError({ method: "password", message: messageForError(cause, "Could not sign in. Check your connection and try again.") });
    } finally {
      setPending(undefined);
    }
  }

  async function signInWithPasskey() {
    if (disabled) return;
    const fallback = "Could not sign in with a passkey. Try again or use another sign-in method.";
    setPending("passkey");
    setError(undefined);
    try {
      const auth = await loadPasskeyAuth();
      requirePasskeyResult(await auth.signIn.passkey(), fallback);
      const { user } = await signedInSession();
      onSuccess(user);
    } catch (cause) {
      setError({ method: "passkey", message: messageForError(cause, fallback) });
    } finally {
      setPending(undefined);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void signIn(String(fields.get("email") ?? "").trim(), String(fields.get("password") ?? ""));
  }

  if (twoFactorRequired) return <main className="gate">
    <div className="sign-in">
      <Brand />
      <PasswordSecondFactor onBack={() => setTwoFactorRequired(false)} onVerified={async () => {
        const { user } = await signedInSession();
        onSuccess(user);
      }} />
    </div>
  </main>;

  const demoAccounts = demo && passwordSignIn && (!required || emergencyOpen) && (
    <div className="demo-sign-in" role="group" aria-label="Demo accounts">
      {["Johnny", "Nora"].map(name => <button key={name} type="button" className="secondary" disabled={disabled}
        onClick={() => void signIn(name.toLowerCase() + "@example.test", "eldstad-demo-password")}>
        <span aria-hidden="true">{name[0]}</span>Try as {name}
      </button>)}
    </div>
  );

  return (
    <main className="gate">
      <div className="sign-in">
        <Brand />
        {showDemo ? <>
          <div className="gate-heading">
            <h1>Try the workspace</h1>
            <p>Choose a demo account. Open the other in a private window to chat with yourself.</p>
          </div>
          {demoAccounts}
          {pending && <p role="status">Signing in…</p>}
          {error && <p role="alert" className="form-error">{error.message}</p>}
        </> : <h1>Sign in</h1>}
        {quickDemo && <button className="gate-link demo-toggle" type="button" disabled={disabled}
          onClick={() => { setError(undefined); setManualSignIn(!manualSignIn); }}>
          {showDemo ? "Sign in with email" : "Choose a demo account"}
        </button>}
        {notice && <p className="input-hint" role="status">{notice}</p>}
        {companySso && <CompanySsoAction intent="signin" name={companySso.name} result={ssoResult}
          disabled={Boolean(pending) || googlePending} onPendingChange={setSsoPending} />}
        {required && <button className="gate-link sign-in-emergency" type="button" aria-expanded={emergencyOpen}
          aria-controls="sign-in-fallback" disabled={disabled} onClick={() => setEmergencyOpen((open) => !open)}>
          Emergency sign-in
        </button>}
        {hasFallbackOptions && <div id="sign-in-fallback" className="sign-in-fallback" hidden={!showFallback}>
          {required && <p className="input-hint">Available to the designated workspace owner.</p>}
          {(usePasskey || googleSignIn || (companySso && !required && passwordSignIn)) && <div className="sign-in-methods">
            {googleSignIn && <GoogleAction intent="signin" callbackError={googleError} disabled={Boolean(pending) || ssoPending}
              onPendingChange={setGooglePending} />}
            {usePasskey && <button type="button" className="secondary" disabled={disabled}
              onClick={() => void signInWithPasskey()}>{pending === "passkey" ? "Waiting for your device…" : "Use a passkey"}</button>}
            {error?.method === "passkey" && <p role="alert" className="form-error">{error.message}</p>}
            {passwordSignIn && <div className="google-action-divider" aria-hidden="true">or</div>}
          </div>}
          {!passwordSignIn && !companySso && !googleSignIn && passkeySignIn && !usePasskey &&
            <p role="alert">Use a browser that supports passkeys to sign in.</p>}
          {passwordSignIn && <form onSubmit={submit}>
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" autoComplete="username" required />
            <label htmlFor="password">Password</label>
            <input id="password" name="password" type="password" autoComplete="current-password" required />
            {error?.method === "password" && <p role="alert" className="form-error">{error.message}</p>}
            <button className="primary" disabled={disabled}>{pending === "password" ? "Signing in…" : "Sign in"}</button>
          </form>}
        </div>}
        {!companySso && !hasFallbackOptions && <p role="alert">Sign-in is unavailable. Ask your workspace owner for help.</p>}
        {!quickDemo && demoAccounts}
        {!demo && (openSignup || showRecovery) && <div className="gate-heading">
          {openSignup && <a className="gate-link" href="/signup">Create an account</a>}
          {showRecovery && <a className="gate-link" href="/reset-password">Forgot password?</a>}
        </div>}
      </div>
    </main>
  );
}

function App() {
  const [user, setUser] = useState<ChatUser | null>(null);
  const [demo, setDemo] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [offerPushRelaySetup, setOfferPushRelaySetup] = useState(false);
  const [openSignup, setOpenSignup] = useState(false);
  const [signupChallengeSiteKey, setSignupChallengeSiteKey] = useState<string>();
  const [emailSignup, setEmailSignup] = useState(true);
  const [passwordSignIn, setPasswordSignIn] = useState(true);
  const [googleSignIn, setGoogleSignIn] = useState(false);
  const [passkeySignIn, setPasskeySignIn] = useState(false);
  const [companySso, setCompanySso] = useState<CompanySso>();
  const [authReturn, setAuthReturn] = useState<{
    section?: "security" | "signin" | "moderation";
    providerJoin?: string;
    googleError?: string;
    ssoResult?: CompanySsoResult;
  }>(() => {
    const query = new URLSearchParams(window.location.search);
    const section = query.get("settings");
    const ssoResult = query.get("sso");
    return {
      section: section === "security" || section === "signin" || section === "moderation" ? section : undefined,
      providerJoin: query.get("providerJoin") ?? undefined,
      googleError: query.get("googleError") ?? undefined,
      ssoResult: ssoResult === "linked" || ssoResult === "tested" || ssoResult === "failed" || ssoResult === "domain_not_allowed" ? ssoResult : undefined,
    };
  });
  const [joinPage, setJoinPage] = useState(currentJoinPage);
  const [agentOAuthRequest] = useState(() => {
    if (!/^\/mcp\/connect\/?$/.test(window.location.pathname)) return;
    const request = new URLSearchParams(window.location.search).get("request") ?? "";
    return /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(request) ? request : "";
  });
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);

  const updateSignInOptions = useCallback(({ demo: isDemo, setupRequired: needsSetup, openSignup: acceptsSignup,
    passwordSignIn: allowsPassword, googleSignIn: allowsGoogle, passkeySignIn: allowsPasskeys, emailSignup: allowsEmail,
    companySso: companyProvider, signupChallengeSiteKey: challengeSiteKey }: BrowserSession) => {
    setOpenSignup(!isDemo && !needsSetup && Boolean(acceptsSignup));
    setPasswordSignIn(allowsPassword ?? true);
    setGoogleSignIn(!isDemo && !needsSetup && Boolean(allowsGoogle));
    setPasskeySignIn(!isDemo && !needsSetup && Boolean(allowsPasskeys));
    setEmailSignup(allowsEmail ?? true);
    setCompanySso(!isDemo && !needsSetup ? companyProvider : undefined);
    setSignupChallengeSiteKey(challengeSiteKey);
  }, []);

  useEffect(() => {
    if (!user) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("settings") !== "moderation") return;
    url.searchParams.delete("settings");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, [user]);

  useEffect(() => {
    const controller = new AbortController();
    api.session(controller.signal).then((session) => {
      if (controller.signal.aborted) return;
      if (!session.user) void clearConversationCache();
      setUser(session.user);
      setDemo(session.demo);
      setSetupRequired(session.setupRequired);
      updateSignInOptions(session);
      setStatus("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setStatus("failed");
    });
    return () => controller.abort();
  }, [attempt, updateSignInOptions]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const settings = url.searchParams.get("settings");
    const cleanSettings = settings === "security" || settings === "signin";
    const cleanError = url.searchParams.has("googleError");
    const cleanSso = url.searchParams.has("sso");
    if (!cleanSettings && !cleanError && !cleanSso) return;
    if (cleanSettings) url.searchParams.delete("settings");
    if (cleanError) url.searchParams.delete("googleError");
    if (cleanSso) url.searchParams.delete("sso");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, []);

  useEffect(() => {
    const syncJoinPage = () => setJoinPage(currentJoinPage());
    window.addEventListener("hashchange", syncJoinPage);
    return () => window.removeEventListener("hashchange", syncJoinPage);
  }, []);

  const signedOut = useCallback(() => {
    void clearConversationCache();
    setUser(null);
    setOfferPushRelaySetup(false);
    setNotice("");
    setOpenSignup(false);
    setAuthReturn({});
    setAttempt((previous) => previous + 1);
  }, []);

  useEffect(() => {
    if (!user || user.guest) return;
    return watchSessionActivity(async (signal) => {
      try {
        await api.refreshSession(signal);
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && error.status === 401) signedOut();
        else throw error;
      }
    });
  }, [user?.id, user?.guest, signedOut]);

  const finishPushRelaySetup = useCallback(() => setOfferPushRelaySetup(false), []);

  const signInForAgentOAuth = useCallback(() => {
    setUser(null);
    setNotice("Sign in to continue connecting your bot.");
  }, []);

  async function accountCreated(email: string, password: string, createdWorkspace = false) {
    try {
      const result = await api.signIn(email, password);
      if (result.twoFactorRedirect) throw new Error("Two-factor verification required");
      const session = await signedInSession();
      setUser(session.user);
      setOfferPushRelaySetup(createdWorkspace && !session.user.guest);
      updateSignInOptions(session);
    } catch {
      setNotice("Your account is ready. Sign in to continue.");
    }
    window.history.replaceState(null, "", "/");
    setSetupRequired(false);
    setJoinPage(undefined);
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
  if (!user && !demo && !setupRequired && (authReturn.providerJoin === "google" || authReturn.providerJoin === "company")) {
    return <ProviderJoinConfirmation provider={authReturn.providerJoin} challengeSiteKey={signupChallengeSiteKey} />;
  }
  if (agentOAuthRequest !== undefined) {
    if (!agentOAuthRequest || setupRequired || user?.guest) return <main className="gate">
      <section className="sign-in">
        <Brand />
        <h1>Connect an app to a bot</h1>
        <p role="alert">{agentOAuthRequest ? "Workspace membership is required to connect a bot." : "Start the connection again from your app."}</p>
        <a className="gate-link" href="/">Return to Eldstad</a>
      </section>
    </main>;
    if (user) return <AgentOAuthConsent request={agentOAuthRequest} user={user} onSessionExpired={signInForAgentOAuth} />;
    return <SignIn demo={demo} openSignup={false} passwordSignIn={passwordSignIn} googleSignIn={googleSignIn} passkeySignIn={passkeySignIn}
      googleError={authReturn.googleError} companySso={companySso} ssoResult={authReturn.ssoResult}
      notice={notice || "Sign in to connect an app to your bot."} onSuccess={setUser} />;
  }
  if (joinPage?.kind === "invalid") return <InvitationGate onSignOut={signedOut} />;
  if (joinPage?.kind === "open") {
    if (user || !openSignup) return <InvitationGate user={user ?? undefined} onSignOut={signedOut} signup />;
    return <WorkspaceSignupRequest allowEmail={emailSignup} googleSignIn={googleSignIn} googleError={authReturn.googleError}
      companySso={companySso} ssoResult={authReturn.ssoResult} challengeSiteKey={signupChallengeSiteKey} />;
  }
  if (joinPage) {
    if (user) return <InvitationGate user={user} onSignOut={signedOut} signup={joinPage.kind === "verified"} />;
    if (joinPage.kind === "guest" || joinPage.kind === "guest-verified") {
      return <GuestInvitation key={joinPage.token} token={joinPage.token} verified={joinPage.kind === "guest-verified"}
        googleSignIn={googleSignIn} companySso={companySso} googleError={authReturn.googleError}
        ssoResult={authReturn.ssoResult} onCreated={accountCreated} />;
    }
    if (joinPage.kind === "shareable") return emailSignup || googleSignIn || companySso
      ? <WorkspaceSignupRequest key={joinPage.token} inviteToken={joinPage.token} allowEmail={emailSignup}
        googleSignIn={googleSignIn} googleError={authReturn.googleError} companySso={companySso} ssoResult={authReturn.ssoResult}
        challengeSiteKey={signupChallengeSiteKey} />
      : <InvitationGate onSignOut={signedOut} />;
    return <WorkspaceOnboarding key={joinPage.token}
      mode={{ kind: joinPage.kind === "verified" ? "verified" : "join", token: joinPage.token }}
      passwordSignIn={passwordSignIn} googleSignIn={googleSignIn} googleError={authReturn.googleError} companySso={companySso}
      ssoResult={authReturn.ssoResult} onCreated={accountCreated} />;
  }
  if (user?.guest) return <GuestChat key={user.id} user={user} onSignOut={signedOut} />;
  if (user && offerPushRelaySetup) return <WorkspacePushRelayOnboarding
    onContinue={finishPushRelaySetup} onSessionExpired={signedOut} />;
  if (user) return <Chat key={user.id} user={user} googleSignIn={googleSignIn} passkeySignIn={passkeySignIn}
    openSettingsSection={authReturn.section} googleLinkError={authReturn.section === "security" ? authReturn.googleError : undefined}
    demo={demo} companySsoResult={authReturn.ssoResult} onSignInOptionsChanged={updateSignInOptions}
    onProfileUpdated={setUser} onSignOut={signedOut} />;
  if (setupRequired) return <WorkspaceOnboarding mode={{ kind: "setup" }}
    onCreated={(email, password) => accountCreated(email, password, true)} />;
  return <SignIn demo={demo} openSignup={openSignup && emailSignup && !companySso?.required} passwordSignIn={passwordSignIn} googleSignIn={googleSignIn} passkeySignIn={passkeySignIn}
    googleError={authReturn.googleError} companySso={companySso} ssoResult={authReturn.ssoResult} notice={notice} onSuccess={setUser} />;
}

initializeAppearance();
initializeTimeFormat();
const root = createRoot(document.getElementById("root")!);
const path = window.location.pathname;
const policyPath = path.replace(/\/$/, "");
const policyKind = policyPath === communityPolicyPaths.rules ? "rules" : policyPath === communityPolicyPaths.privacy ? "privacy" : undefined;
if (policyKind) {
  root.render(<CommunityPolicyPage kind={policyKind} />);
} else if (/^\/reset-password\/?$/.test(path)) {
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
  if (!policyKind && !/^\/(?:reset-password|guest-join|join|signup|share|mcp\/connect)\/?$/.test(path)) {
    navigator.serviceWorker.addEventListener("message", openNotification);
  }
  void navigator.serviceWorker.register("/sw.js").catch(() => {
    // The web app still works in browsers that block service worker registration.
  });
}
