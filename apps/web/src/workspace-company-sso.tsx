import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, messageForError } from "./api";
import type { CompanySso, CompanySsoConfiguration, CompanySsoResult } from "./api";
import { CompanySsoAction } from "./company-sso";
import { OptionPicker } from "./search-channel-picker";

type ProviderDraft = { name: string; issuer: string; clientId: string; clientSecret: string };

export function WorkspaceCompanySso({ active, result, onPendingChange, onSessionExpired, onCompanySsoChanged }: {
  active: boolean;
  result?: CompanySsoResult;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
  onCompanySsoChanged: (provider: CompanySso | undefined) => void;
}) {
  const id = useId();
  const request = useRef<AbortController | null>(null);
  const [configuration, setConfiguration] = useState<CompanySsoConfiguration>();
  const [draft, setDraft] = useState<Partial<ProviderDraft>>({});
  const [emergencyOwnerId, setEmergencyOwnerId] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<"provider" | "policy" | "remove">();
  const [testPending, setTestPending] = useState(false);
  const [confirmation, setConfirmation] = useState<"require" | "remove">();
  const [notice, setNotice] = useState(() => result === "tested" ? "Connection tested. Your owner account is connected." : "");
  const [error, setError] = useState(() => result === "failed"
    ? "The connection test didn’t finish. Check the provider settings and try again." : "");
  const [copyNotice, setCopyNotice] = useState("");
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
  const busy = loading || Boolean(pending) || testPending;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    api.companySsoConfiguration(controller.signal).then((value) => {
      if (!controller.signal.aborted) setConfiguration(value);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load company sign-in settings. Try again."));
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

  async function change(kind: NonNullable<typeof pending>, run: (signal: AbortSignal) => Promise<CompanySsoConfiguration | void>,
    success: string, fallback: string) {
    if (!configuration || busy || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setNotice("");
    setPending(kind);
    onPendingChange(true);
    try {
      const updated = await run(controller.signal);
      if (controller.signal.aborted) return;
      setDraft({});
      setConfirmation(undefined);
      setNotice(success);
      setConfiguration(updated ?? { ...configuration, provider: undefined, canRequire: false });
      const companyProvider = updated?.provider;
      onCompanySsoChanged(companyProvider?.tested ? { name: companyProvider.name, required: companyProvider.required } : undefined);
      const session = await api.session(controller.signal).catch(() => undefined);
      if (!controller.signal.aborted && session && !session.user) onSessionExpired();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, fallback));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        onPendingChange(false);
        setPending(undefined);
      }
    }
  }

  function edit(key: keyof ProviderDraft, value: string) {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setError("");
    setNotice("");
    setConfirmation(undefined);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!readyToSave) return;
    void change("provider", (signal) => api.saveCompanySso({
      name: values.name.trim(), issuer: values.issuer.trim(), clientId: values.clientId.trim(),
      clientSecret: values.clientSecret || undefined,
    }, signal), "Provider saved.", "Could not save the provider. Check its settings and try again.");
  }

  function requireSso(required: boolean) {
    if (required && (!configuration?.canRequire || !selectedOwner)) return;
    void change("policy", (signal) => api.updateCompanySsoPolicy({ required, emergencyOwnerId: required ? selectedOwner?.id : undefined }, signal),
      required ? "Company sign-in is required." : "Company sign-in is optional.", "Could not change the sign-in requirement. Try again.");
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

  if (!configuration) return error && !loading ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading company sign-in…</p>;

  return <div className="settings-panel-stack workspace-company-sso">
    <p className="input-hint">Connect an OpenID Connect provider to let members sign in with their company accounts.</p>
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
    {provider && <div className="security-section">
      <h4>Connection test</h4>
      <p className="input-hint">{provider.tested ? "Connection verified."
        : "Sign in with a company account that uses your Eldstad email. This tests the connection and links your owner account."}</p>
      <CompanySsoAction intent="test" disabled={Boolean(pending) || loading || changed} onPendingChange={testChange}
        onSessionExpired={onSessionExpired} />
    </div>}
    {provider?.tested && <div className="security-section">
      <div className="security-section-heading">
        <h4>Sign-in policy</h4>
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
            "Provider removed.", "Could not remove the provider. Try again.")}>Remove provider</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmation(undefined)}>Cancel</button>
        </div>
      </div> : <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmation("remove")}>Remove provider</button>}
    </div>}
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}
