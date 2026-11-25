import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, messageForError } from "./api";
import type { BrowserSession, CompanySsoConfiguration, CompanySsoResult, SignInMethods, WorkspaceSignInPolicy } from "./api";
import { CompanySsoAction } from "./company-sso";
import { OptionPicker } from "./search-channel-picker";
import { WorkspaceJoiningPolicy } from "./workspace-joining";

type ProviderDraft = { name: string; issuer: string; clientId: string; clientSecret: string };

const signInMethods = [
  { id: "password", label: "Email and password", unavailable: "Unavailable" },
  { id: "passkey", label: "Passkeys", unavailable: "Requires a secure workspace URL" },
  { id: "google", label: "Google", unavailable: "Google credentials are not configured" },
  { id: "companySso", label: "Company SSO (OIDC)", unavailable: "Set up and test an OpenID Connect provider below" },
] as const;

export function WorkspaceCompanySso({ active, result, onPendingChange, onSessionExpired, onSignInOptionsChanged }: {
  active: boolean;
  result?: CompanySsoResult;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
  onSignInOptionsChanged: (session: BrowserSession) => void;
}) {
  const id = useId();
  const request = useRef<AbortController | null>(null);
  const [configuration, setConfiguration] = useState<CompanySsoConfiguration>();
  const [signInPolicy, setSignInPolicy] = useState<WorkspaceSignInPolicy>();
  const [methodDraft, setMethodDraft] = useState<Partial<SignInMethods>>({});
  const [draft, setDraft] = useState<Partial<ProviderDraft>>({});
  const [setupOpen, setSetupOpen] = useState(false);
  const [emergencyOwnerId, setEmergencyOwnerId] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<"methods" | "provider" | "policy" | "remove">();
  const [testPending, setTestPending] = useState(false);
  const [joiningPending, setJoiningPending] = useState(false);
  const [joiningRevision, setJoiningRevision] = useState(0);
  const [confirmation, setConfirmation] = useState<"require" | "remove">();
  const [notice, setNotice] = useState(() => result === "tested" ? "Connection tested. Your owner account is connected." : "");
  const [error, setError] = useState(() => result === "failed"
    ? "The connection test didn’t finish. Check the provider settings and try again." : "");
  const [copyNotice, setCopyNotice] = useState("");
  const [methodsNotice, setMethodsNotice] = useState("");
  const [methodsError, setMethodsError] = useState("");
  const provider = configuration?.provider;
  const configuredValues = { name: provider?.name ?? "", issuer: provider?.issuer ?? "", clientId: provider?.clientId ?? "", clientSecret: "" };
  const values = { ...configuredValues, ...draft };
  const connectionChanged = values.issuer.trim() !== configuredValues.issuer || values.clientId.trim() !== configuredValues.clientId;
  const changed = connectionChanged || values.name.trim() !== configuredValues.name || Boolean(values.clientSecret);
  const readyToSave = Boolean(values.name.trim() && values.issuer.trim() && values.clientId.trim()
    && (values.clientSecret || (provider?.hasClientSecret && !connectionChanged)) && changed);
  const eligibleOwners = configuration?.owners.filter((owner) => owner.eligibleForEmergency) ?? [];
  const selectedOwner = eligibleOwners.find(({ id: ownerId }) => ownerId === (emergencyOwnerId || provider?.emergencyOwnerId));
  const savedEmergencyOwner = configuration?.owners.find(({ id: ownerId }) => ownerId === provider?.emergencyOwnerId);
  const changingSignIn = loading || Boolean(pending) || testPending;
  const busy = changingSignIn || joiningPending;
  const methods = signInPolicy && { ...signInPolicy.allowed, ...methodDraft };
  const methodsChanged = signInMethods.some(({ id }) => methods?.[id] !== signInPolicy?.allowed[id]);
  const hasAllowedMethod = signInMethods.some(({ id }) => signInPolicy?.available[id] && methods?.[id]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    Promise.all([api.companySsoConfiguration(controller.signal), api.workspaceSignInPolicy(controller.signal)]).then(([value, policy]) => {
      if (!controller.signal.aborted) {
        setConfiguration(value);
        setSignInPolicy(policy);
        setMethodDraft({});
      }
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load sign-in settings. Try again."));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [active, attempt, onSessionExpired]);

  useEffect(() => () => {
    if (!request.current) return;
    request.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  async function change<T>(kind: NonNullable<typeof pending>, run: (signal: AbortSignal) => Promise<T>,
    apply: (updated: T) => void, success: string, fallback: string) {
    if (!configuration || busy || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const showError = kind === "methods" ? setMethodsError : setError;
    const showNotice = kind === "methods" ? setMethodsNotice : setNotice;
    showError("");
    showNotice("");
    setPending(kind);
    onPendingChange(true);
    try {
      const updated = await run(controller.signal);
      if (controller.signal.aborted) return;
      apply(updated);
      setJoiningRevision((revision) => revision + 1);
      showNotice(success);
      const session = await api.session(controller.signal).catch(() => undefined);
      if (!controller.signal.aborted && session) {
        onSignInOptionsChanged(session);
        if (!session.user) onSessionExpired();
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else showError(messageForError(cause, fallback));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        onPendingChange(false);
        setPending(undefined);
      }
    }
  }

  function applyConfiguration(updated?: CompanySsoConfiguration) {
    setConfiguration((current) => updated ?? (current && { ...current, provider: undefined, canRequire: false }));
    setSignInPolicy((current) => current && {
      ...current,
      required: Boolean(updated?.provider?.required),
      available: { ...current.available, companySso: Boolean(updated?.provider?.tested) },
    });
    setDraft({});
    setSetupOpen(false);
    setConfirmation(undefined);
  }

  function saveMethods(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!methods || !methodsChanged || !hasAllowedMethod || signInPolicy?.required) return;
    void change("methods", async (signal) => {
      const policy = await api.updateWorkspaceSignInPolicy(methods, signal);
      const oidc = await api.companySsoConfiguration(signal).catch(() => undefined);
      return { policy, oidc };
    }, ({ policy, oidc }) => {
      setSignInPolicy(policy);
      setMethodDraft({});
      if (oidc) setConfiguration(oidc);
    }, "Sign-in methods saved.", "Could not save the allowed sign-in methods. Try again.");
  }

  function edit(key: keyof ProviderDraft, value: string) {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setError("");
    setNotice("");
    setConfirmation(undefined);
  }

  function toggleSetup() {
    if (setupOpen) {
      setDraft({});
      setError("");
      setCopyNotice("");
    }
    setSetupOpen(!setupOpen);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!readyToSave) return;
    void change("provider", (signal) => api.saveCompanySso({
      name: values.name.trim(), issuer: values.issuer.trim(), clientId: values.clientId.trim(),
      clientSecret: values.clientSecret || undefined,
    }, signal), applyConfiguration, "Provider saved.", "Could not save the provider. Check its settings and try again.");
  }

  function requireSso(required: boolean) {
    if (required && (!configuration?.canRequire || !selectedOwner)) return;
    void change("policy", (signal) => api.updateCompanySsoPolicy({ required, emergencyOwnerId: required ? selectedOwner?.id : undefined }, signal),
      applyConfiguration, required ? "Company sign-in is required." : "Company sign-in is optional.", "Could not change the sign-in requirement. Try again.");
  }

  async function copyCallbackUrl() {
    if (!configuration) return;
    try {
      await navigator.clipboard.writeText(configuration.callbackUrl);
      setCopyNotice("Callback URL copied.");
    } catch {
      setCopyNotice("You can select and copy the callback URL.");
    }
  }

  const testChange = useCallback((value: boolean) => {
    setTestPending(value);
    onPendingChange(value);
  }, [onPendingChange]);
  const joiningChange = useCallback((value: boolean) => {
    setJoiningPending(value);
    onPendingChange(value);
  }, [onPendingChange]);

  if (!configuration || !signInPolicy || !methods) return error && !loading ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading sign-in settings…</p>;

  return <div className="settings-panel-stack workspace-company-sso">
    <form className="security-section" aria-label="Allowed sign-in methods" onSubmit={saveMethods}>
      <h4>Allowed sign-in methods</h4>
      <p className="input-hint">{signInPolicy.required
        ? "Members use company SSO. The designated emergency owner can use a password or passkey."
        : "Choose which methods members can use to sign in to this workspace."}</p>
      <div className="sign-in-policy-methods">
        {signInMethods.map(({ id: method, label, unavailable }) => {
          const labelId = `${id}-${method}-label`;
          const descriptionId = `${id}-${method}-description`;
          const available = signInPolicy.available[method];
          const emergencyMethod = method === "password" || method === "passkey";
          let status: string | undefined = available ? undefined : unavailable;
          if (available && signInPolicy.required && method !== "companySso") {
            status = emergencyMethod ? "Emergency owner only" : "Off while company SSO is required";
          }
          return <label className="sign-in-policy-method" key={method}>
            <span><span id={labelId}>{label}</span>{status && <small id={descriptionId}>{status}</small>}</span>
            <input type="checkbox" checked={available && (signInPolicy.required ? method === "companySso" : methods[method])}
              aria-labelledby={labelId}
              aria-describedby={status ? descriptionId : undefined}
              disabled={busy || signInPolicy.required || !available} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setMethodDraft((previous) => ({ ...previous, [method]: checked }));
                setMethodsNotice("");
                setMethodsError("");
              }} />
          </label>;
        })}
      </div>
      {!signInPolicy.required && <>
        {methodsChanged && !hasAllowedMethod && <p className="form-error" role="alert">Keep at least one sign-in method available.</p>}
        {methodsError && <p className="form-error" role="alert">{methodsError}</p>}
        {methodsNotice && <p className="members-notice" role="status">{methodsNotice}</p>}
        <button type="submit" className="primary" disabled={busy || !methodsChanged || !hasAllowedMethod}>
          {pending === "methods" ? "Saving…" : "Save sign-in methods"}
        </button>
      </>}
    </form>
    <WorkspaceJoiningPolicy active={active} blocked={changingSignIn} revision={joiningRevision}
      onPendingChange={joiningChange} onSessionExpired={onSessionExpired} />
    <div className="security-section">
      <h4>Company SSO (OIDC)</h4>
      <p className="input-hint">Connect an OpenID Connect provider to let members sign in with their company accounts.</p>
      {!provider && <button type="button" className="secondary" aria-expanded={setupOpen}
        aria-controls={setupOpen ? `${id}-setup` : undefined} disabled={busy} onClick={toggleSetup}>
        {setupOpen ? "Cancel setup" : "Set up company SSO"}
      </button>}
    </div>
    {(provider || setupOpen) && <div className="settings-panel-stack" id={`${id}-setup`}>
      <div className="security-section">
        <h4>Callback URL</h4>
        <p className="input-hint">Add this as an allowed redirect URI in your identity provider.</p>
        <div className="company-sso-callback">
          <code>{configuration.callbackUrl}</code>
          <button type="button" className="secondary" disabled={busy} onClick={() => void copyCallbackUrl()}>Copy URL</button>
        </div>
        {copyNotice && <p className="input-hint" role="status">{copyNotice}</p>}
      </div>
      {provider?.required ? <div className="security-section">
        <h4>OpenID Connect provider</h4>
        <p>{provider.name}</p>
        <p className="input-hint">{provider.issuer}</p>
        <p className="input-hint">Make company sign-in optional to edit provider settings.</p>
      </div> : <form className="channel-form" onSubmit={save}>
        <label htmlFor={`${id}-name`}>Provider name</label>
        <input id={`${id}-name`} value={values.name} maxLength={80} required readOnly={busy} onChange={(event) => edit("name", event.currentTarget.value)} />
        <label htmlFor={`${id}-issuer`}>Issuer URL</label>
        <input id={`${id}-issuer`} type="url" value={values.issuer} maxLength={2048} required readOnly={busy}
          autoCapitalize="none" spellCheck={false} onChange={(event) => edit("issuer", event.currentTarget.value)} />
        <label htmlFor={`${id}-client`}>Client ID</label>
        <input id={`${id}-client`} value={values.clientId} maxLength={256} required readOnly={busy}
          autoCapitalize="none" spellCheck={false} onChange={(event) => edit("clientId", event.currentTarget.value)} />
        <label htmlFor={`${id}-secret`}>Client secret</label>
        <input id={`${id}-secret`} type="password" autoComplete="new-password" value={values.clientSecret} maxLength={4096}
          required={!provider?.hasClientSecret || connectionChanged} readOnly={busy} onChange={(event) => edit("clientSecret", event.currentTarget.value)} />
        {provider?.hasClientSecret && <p className="input-hint">Enter the client secret when changing the issuer or client ID.</p>}
        <button type="submit" className="primary" disabled={busy || !readyToSave}>{pending === "provider" ? "Saving…" : "Save provider"}</button>
      </form>}
    </div>}
    {provider && <div className="security-section">
      <h4>Connection test</h4>
      <p className="input-hint">{provider.tested ? "Connection verified."
        : "Sign in with a company account that uses your Eldstad email. This tests the connection and links your owner account."}</p>
      {provider.tested && !signInPolicy.allowed.companySso &&
        <p className="input-hint">Enable Company SSO (OIDC) under Allowed sign-in methods to make it available to members.</p>}
      <CompanySsoAction intent="test" disabled={busy || changed} onPendingChange={testChange}
        onSessionExpired={onSessionExpired} />
    </div>}
    {provider?.tested && (signInPolicy.allowed.companySso || provider.required) && <div className="security-section">
      <div className="security-section-heading">
        <h4>Require company SSO</h4>
        <button type="button" className="secondary" disabled={busy} onClick={() => setAttempt((previous) => previous + 1)}>Refresh</button>
      </div>
      {provider.required ? <>
        <p className="input-hint">Members sign in through {provider.name}.</p>
        {savedEmergencyOwner && <p className="input-hint">Emergency owner: <strong>{savedEmergencyOwner.name}</strong></p>}
        <button type="button" className="secondary" disabled={busy} onClick={() => requireSso(false)}>Make company sign-in optional</button>
      </> : <>
        <p className="input-hint">Members can connect their company accounts in Settings → Security.</p>
        {configuration.unlinkedMembers > 0 && <p className="input-hint">{configuration.unlinkedMembers} active {configuration.unlinkedMembers === 1 ? "member has" : "members have"} yet to connect.</p>}
        <p className="input-hint">The owner who tested the connection must use company sign-in. Choose a different owner with a password or passkey for emergency access.</p>
        <OptionPicker label="Emergency owner" value={selectedOwner?.id ?? ""} options={[
          { id: "", label: "Choose an owner" }, ...eligibleOwners.map(({ id: ownerId, name, email }) => ({ id: ownerId, label: `${name} (${email})` })),
        ]} disabled={busy || eligibleOwners.length === 0} onChange={(ownerId) => {
          setEmergencyOwnerId(ownerId);
          setConfirmation(undefined);
        }} stacked />
        {confirmation === "require" ? <div className="security-confirm">
          <p>Require company sign-in for everyone except the selected emergency owner? Members signed in another way will need to sign in again.</p>
          <div className="security-actions">
            <button type="button" className="primary" disabled={busy || !configuration.canRequire || !selectedOwner} onClick={() => requireSso(true)}>Require sign-in</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmation(undefined)}>Cancel</button>
          </div>
        </div> : <button type="button" className="secondary" disabled={busy || changed || !configuration.canRequire || !selectedOwner}
          onClick={() => setConfirmation("require")}>Require company sign-in</button>}
      </>}
    </div>}
    {provider && !provider.required && <div className="security-section">
      {confirmation === "remove" ? <div className="security-confirm">
        <p>Remove this company sign-in provider?</p>
        <div className="security-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => void change("remove", api.removeCompanySso,
            () => applyConfiguration(), "Provider removed.", "Could not remove the provider. Try again.")}>Remove provider</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmation(undefined)}>Cancel</button>
        </div>
      </div> : <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmation("remove")}>Remove provider</button>}
    </div>}
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}
