import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { maxBuiltInAgentConnectors } from "@eldstad/protocol";
import type { AiProviderKind, BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentConnectorInput, BuiltInAgentConnectorTool, BuiltInAgentSettings } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { avatarTypes, AvatarPreparationError, prepareAvatar } from "./prepare-avatar";
import { ProviderModelPicker } from "./provider-model-picker";
import { OptionPicker } from "./search-channel-picker";
import { aiProviderLabels } from "./workspace-ai-providers";

type Provider = BuiltInAgentConfigInput["provider"];
const agentName = /^[a-z0-9](?:[a-z0-9\x2d]{0,38}[a-z0-9])?$/;
const maxConnectorTools = 12;
type SavedConnector = BuiltInAgentConfig["connectors"][number];
type ConnectorAuth = NonNullable<BuiltInAgentConnectorInput["auth"]>;
const connectorAuthOptions: { id: ConnectorAuth; label: string }[] = [
  { id: "oauth", label: "OAuth" },
  { id: "bearer", label: "Bearer token" },
  { id: "none", label: "No authentication" },
];
const oauthCheckInterval = 2_500;
type OAuthConsent = { flowId: string; authorizationUrl: string; opened: boolean };
type ConnectorDraft = {
  key: number;
  url: string;
  tools: string[];
  token: string;
  auth: ConnectorAuth;
  oauthFlowId?: string;
  oauthPending?: boolean;
  oauthReconnect?: boolean;
  catalog?: BuiltInAgentConnectorTool[];
  discovering?: boolean;
  error?: string;
};
type AgentDraft = Omit<BuiltInAgentConfigInput, "connectors"> & { connectors: ConnectorDraft[] };

function savedAuth(connector: SavedConnector): ConnectorAuth {
  if (connector.oauthStatus) return "oauth";
  return connector.hasToken ? "bearer" : "none";
}

function draftFor(config: BuiltInAgentConfig | undefined, defaultProvider: AiProviderKind = "openai"): AgentDraft {
  return {
    name: config?.name ?? "",
    instructions: config?.instructions ?? "",
    channelId: config?.channelId ?? "",
    enabled: config?.enabled ?? false,
    web: config?.web ?? false,
    provider: { kind: config?.provider.kind ?? defaultProvider, model: config?.provider.model ?? "" },
    connectors: config?.connectors.map((connector, key) => ({
      key, url: connector.url, tools: connector.tools, token: "", auth: savedAuth(connector),
    })) ?? [],
  };
}

function normalizedEndpoint(value: string) {
  try {
    const url = new URL(value.trim());
    if (url.protocol === "https:" && !url.username && !url.password && !/[?#]/.test(url.href)) {
      return url.href;
    }
  } catch {
    return undefined;
  }
}

function ConnectorToolChoices({ labelId, catalog, selection, onSelect }: {
  labelId: string;
  catalog?: BuiltInAgentConnectorTool[];
  selection: string[];
  onSelect: (name: string, enabled: boolean) => void;
}) {
  const returnedNames = new Set(catalog?.map(({ name }) => name));
  const missing = selection.filter((name) => !returnedNames.has(name));
  if (!catalog?.length && !missing.length) return null;

  return <ul className="connector-tool-list" aria-labelledby={labelId}>
    {missing.map((name) => <li key={name}>
      <label className="connector-tool-choice">
        <input type="checkbox" checked onChange={() => onSelect(name, false)} />
        <span><strong>{name}</strong>{catalog && <small>Unavailable on this server</small>}</span>
      </label>
    </li>)}
    {catalog?.map(({ name, title, description, readOnly }) => {
      const checked = selection.includes(name);
      return <li key={name}>
        <label className="connector-tool-choice">
          <input type="checkbox" checked={checked} disabled={!checked && (!readOnly || selection.length >= maxConnectorTools)}
            onChange={(event) => onSelect(name, event.currentTarget.checked)} />
          <span>
            <strong>{title || name}</strong>
            {title && title !== name && <code>{name}</code>}
            {description && <small>{description}</small>}
            {!readOnly && <small>Unavailable for read-only access</small>}
          </span>
        </label>
      </li>;
    })}
  </ul>;
}

function ConnectorEditor({ connector, index, agentId, channelId, availableChannel, duplicate, savedConnectors, onChange, onRemove,
  onSessionExpired }: {
  connector: ConnectorDraft;
  index: number;
  agentId?: string;
  channelId: string;
  availableChannel: boolean;
  duplicate: boolean;
  savedConnectors: ReadonlyMap<string, SavedConnector>;
  onChange: (fields: Partial<ConnectorDraft>) => void;
  onRemove: () => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const request = useRef<AbortController>(null);
  const poll = useRef<AbortController>(null);
  const connectButton = useRef<HTMLButtonElement>(null);
  const authorizationLink = useRef<HTMLAnchorElement>(null);
  const [consent, setConsent] = useState<OAuthConsent>();
  const endpoint = normalizedEndpoint(connector.url);
  const savedConnector = endpoint ? savedConnectors.get(endpoint) : undefined;
  const { auth, catalog, discovering, oauthFlowId, oauthPending, oauthReconnect, tools } = connector;
  const canReachConnector = Boolean(endpoint && availableChannel && !duplicate);
  const reconnect = Boolean(oauthReconnect || (!oauthFlowId && savedConnector?.oauthStatus === "reconnect"));
  const connected = Boolean(!reconnect && (oauthFlowId || savedConnector?.oauthStatus === "connected"));
  const canLoadTools = canReachConnector && !oauthPending && (auth !== "oauth" || connected)
    && (auth !== "bearer" || Boolean(connector.token || savedConnector?.hasToken));

  useLayoutEffect(() => () => {
    request.current?.abort();
    poll.current?.abort();
  }, []);

  function stopRequests() {
    request.current?.abort();
    request.current = null;
    poll.current?.abort();
    setConsent(undefined);
  }

  function resetAuthentication(nextAuth: ConnectorAuth, previous?: SavedConnector) {
    stopRequests();
    return {
      auth: nextAuth, token: "", tools: previous && savedAuth(previous) === nextAuth ? previous.tools : [],
      oauthFlowId: undefined, oauthPending: false, oauthReconnect: false, catalog: undefined, discovering: false, error: undefined,
    };
  }

  async function startOAuth() {
    if (!endpoint || !canReachConnector || request.current || oauthPending) return;
    const focusedConnect = document.activeElement === connectButton.current;
    const controller = new AbortController();
    request.current = controller;
    onChange({ oauthPending: true, error: undefined });
    try {
      const flow = await api.startBuiltInAgentConnectorOAuth({ agentId, channelId, url: endpoint }, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.parse(flow.authorizationUrl);
      if (!url || url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid authorization URL.");
      const focused = document.activeElement;
      setConsent({ flowId: flow.flowId, authorizationUrl: url.href, opened: false });
      if (focusedConnect && (focused === connectButton.current || focused === document.body)) {
        requestAnimationFrame(() => authorizationLink.current?.focus());
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      onChange({ oauthPending: false, error: messageForError(cause, "Could not start OAuth. Check the MCP server URL and try again.") });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const finishOAuth = useEffectEvent((flowId?: string, error?: string) => {
    setConsent(undefined);
    onChange(flowId
      ? { oauthFlowId: flowId, oauthPending: false, oauthReconnect: false, catalog: undefined, error: undefined }
      : { oauthPending: false, error });
    if (flowId) void loadTools(flowId);
  });
  const expireSession = useEffectEvent(() => onSessionExpired());

  useEffect(() => {
    if (!consent?.opened) return;
    const { flowId } = consent;
    const controller = new AbortController();
    poll.current = controller;
    let timer: number;
    let checking = false;

    async function check() {
      if (controller.signal.aborted || checking || document.hidden) return;
      window.clearTimeout(timer);
      checking = true;
      try {
        const { status } = await api.builtInAgentConnectorOAuthStatus(flowId, controller.signal);
        if (controller.signal.aborted) return;
        if (status === "connected") finishOAuth(flowId);
        else if (status === "failed") finishOAuth(undefined, "OAuth authorization did not complete. Connect again to retry.");
        else timer = window.setTimeout(check, oauthCheckInterval);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) expireSession();
        finishOAuth(undefined, messageForError(cause, "Could not check authorization. Connect again to retry."));
      } finally {
        checking = false;
      }
    }

    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    void check();
    return () => {
      controller.abort();
      if (poll.current === controller) poll.current = null;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [consent]);

  async function loadTools(completedFlow?: string) {
    if (!endpoint || !(completedFlow ? canReachConnector : canLoadTools) || request.current) return;
    const activeFlow = completedFlow ?? oauthFlowId;
    const controller = new AbortController();
    request.current = controller;
    onChange({ discovering: true, error: undefined });
    try {
      const data = await api.builtInAgentConnectorTools({
        agentId, channelId, url: endpoint, auth,
        ...(auth === "oauth" && activeFlow && { oauthFlowId: activeFlow }),
        ...(auth === "bearer" && connector.token && { token: connector.token }),
      }, controller.signal);
      if (!controller.signal.aborted) onChange({ catalog: data.tools, discovering: false });
    } catch (cause) {
      if (controller.signal.aborted) return;
      const needsReconnect = auth === "oauth" && cause instanceof ApiError && cause.status === 409
        && cause.message === "Reconnect this MCP server to continue.";
      onChange({ catalog: undefined, discovering: false, ...(needsReconnect && { oauthReconnect: true, oauthFlowId: undefined }),
        error: cause instanceof ApiError && cause.status === 401 ? undefined : messageForError(cause, "Could not load tools. Check the connection and try again.") });
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  return <section className="built-in-agent-connector" aria-labelledby={id + "-heading"}>
    <header className="connector-tool-header">
      <h4 id={id + "-heading"}>MCP server {index + 1}</h4>
      <button type="button" className="secondary" aria-label={`Remove MCP server ${index + 1}`} onClick={onRemove}>Remove</button>
    </header>
    <label htmlFor={id + "-url"}>MCP server HTTPS URL</label>
    <input id={id + "-url"} type="url" autoFocus={!connector.url} maxLength={2048} required value={connector.url}
      aria-invalid={Boolean(connector.url && !endpoint) || duplicate}
      aria-describedby={duplicate ? id + "-duplicate" : undefined}
      onChange={(event) => {
        const url = event.currentTarget.value;
        const nextEndpoint = normalizedEndpoint(url);
        if (nextEndpoint === endpoint) onChange({ url });
        else {
          const previous = nextEndpoint ? savedConnectors.get(nextEndpoint) : undefined;
          onChange({ ...resetAuthentication(previous ? savedAuth(previous) : auth, previous), url });
        }
      }} />
    {duplicate && <p id={id + "-duplicate"} className="form-error">This server is already connected to this agent.</p>}
    <OptionPicker label="Authentication" stacked options={connectorAuthOptions} value={auth}
      onChange={(nextAuth) => { if (nextAuth !== auth) onChange(resetAuthentication(nextAuth, savedConnector)); }} />
    {auth === "bearer" && <>
      <label htmlFor={id + "-token"}>Bearer token</label>
      <input id={id + "-token"} type="password" autoComplete="new-password" maxLength={4096}
        placeholder={savedConnector?.hasToken ? "Saved. Enter a new token to replace it." : undefined} value={connector.token}
        onChange={(event) => {
          stopRequests();
          onChange({ catalog: undefined, discovering: false, error: undefined, token: event.currentTarget.value });
        }} />
    </>}
    {auth === "oauth" && <div className="connector-oauth">
      {(connected || reconnect) && <p className="input-hint" role="status">
        {reconnect ? "Reconnect required." : oauthFlowId ? "Connected. Save the agent to use this connection." : "Connected."}
      </p>}
      <div className="connector-oauth-actions">
        {consent ? <a ref={authorizationLink} className="secondary connector-oauth-link" href={consent.authorizationUrl} target="_blank" rel="noopener noreferrer"
          onClick={() => { if (!consent.opened) setConsent({ ...consent, opened: true }); }}>
          Open authorization in a new tab
        </a> : <button ref={connectButton} type="button" className="secondary" disabled={!canReachConnector || oauthPending || discovering} onClick={startOAuth}>
          {oauthPending ? "Preparing connection…" : connected || reconnect ? "Reconnect" : "Connect with OAuth"}
        </button>}
        {oauthPending && <button type="button" className="text-button" onClick={() => {
          stopRequests();
          onChange({ oauthPending: false });
        }}>Cancel connection</button>}
      </div>
      {consent?.opened && <p className="input-hint" role="status">Waiting for authorization. Return here after approving access.</p>}
    </div>}
    <div className="connector-tool-header">
      <h4 id={id + "-tools"}>Allowed tools</h4>
      <button type="button" className="secondary" disabled={discovering || !canLoadTools}
        onClick={() => void loadTools()}>{discovering ? "Loading tools…" : catalog ? "Refresh tools" : "Load tools"}</button>
    </div>
    {connector.error && <p className="form-error" role="alert">{connector.error}</p>}
    {discovering && <span className="sr-only" role="status">Loading MCP tools</span>}
    {canLoadTools && !catalog && !discovering && !connector.error && (!savedConnector || connector.token || oauthFlowId) &&
      <p className="input-hint">Load tools to choose which ones this agent can use.</p>}
    {catalog?.length === 0 && <p className="input-hint" role="status">This server returned no tools.</p>}
    {catalog?.length ? <p className="input-hint" aria-live="polite">{tools.length} of {maxConnectorTools} tools selected</p> : null}
    <ConnectorToolChoices labelId={id + "-tools"} catalog={catalog} selection={tools}
      onSelect={(name, enabled) => onChange({ tools: enabled ? [...tools, name] : tools.filter((tool) => tool !== name) })} />
  </section>;
}

function AgentEditor({ settings, saved, notice, onSaved, onBack, onPendingChange, onSessionExpired }: {
  settings: BuiltInAgentSettings;
  saved?: BuiltInAgentConfig;
  notice: string;
  onSaved: (agent: BuiltInAgentConfig, notice: string) => void;
  onBack: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const action = useRef<AbortController>(null);
  const handle = useRef<HTMLInputElement>(null);
  const avatarInput = useRef<HTMLInputElement>(null);
  const avatarButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState(() => draftFor(saved, settings.providers.find(({ configured }) => configured)?.kind));
  const [pending, setPending] = useState<"save" | "upload" | "remove">();
  const [error, setError] = useState("");
  const [avatarError, setAvatarError] = useState("");
  const nextConnectorKey = useRef(draft.connectors.length);

  useEffect(() => handle.current?.focus(), []);
  useEffect(() => () => {
    if (action.current) {
      action.current.abort();
      onPendingChange(false);
    }
  }, [onPendingChange]);

  function edit(fields: Partial<AgentDraft>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError("");
  }

  const provider: Provider = { kind: draft.provider.kind, model: draft.provider.model.trim() };
  const providerConfigured = settings.providers.some(({ kind, configured }) => kind === provider.kind && configured);
  const availableChannel = settings.channels.some(({ id }) => id === draft.channelId);
  const currentChannel = saved?.channelId;
  const canKeepUnavailableChannel = !draft.enabled && currentChannel === draft.channelId;
  const savedConnectors = new Map(saved?.connectors.map((connector) => [connector.url, connector]));
  const endpoints = draft.connectors.map(({ url }) => normalizedEndpoint(url));
  const duplicateEndpoints = new Set(endpoints.filter((url, index) => url && endpoints.indexOf(url) !== index));
  const validConnectors = draft.connectors.length <= maxBuiltInAgentConnectors && duplicateEndpoints.size === 0
    && draft.connectors.every(({ auth, token, tools, catalog, discovering, oauthFlowId, oauthPending }, index) => {
      const endpoint = endpoints[index];
      if (!endpoint || discovering || oauthPending || tools.length === 0 || tools.length > maxConnectorTools) return false;
      const previous = savedConnectors.get(endpoint);
      const unchangedAuth = previous && savedAuth(previous) === auth && !token && !oauthFlowId;
      const allowedTools = catalog ? catalog.filter(({ readOnly }) => readOnly).map(({ name }) => name)
        : unchangedAuth ? previous.tools : [];
      return tools.every((tool) => allowedTools.includes(tool));
    });
  const input: BuiltInAgentConfigInput = {
    name: draft.name, instructions: draft.instructions.trim(), channelId: draft.channelId, enabled: draft.enabled, provider, web: draft.web,
    connectors: draft.connectors.map(({ url, auth, token, tools, oauthFlowId }, index) => ({
      url: endpoints[index] ?? url, tools, auth,
      ...(auth === "bearer" && token && { token }),
      ...(auth === "oauth" && oauthFlowId && { oauthFlowId }),
    })),
  };
  const unchanged = saved && JSON.stringify(input) === JSON.stringify({ name: saved.name, instructions: saved.instructions,
    channelId: saved.channelId, enabled: saved.enabled, provider: saved.provider, web: saved.web,
    connectors: saved.connectors.map((connector) => ({ url: connector.url, tools: connector.tools, auth: savedAuth(connector) })) });
  const canSave = !unchanged && Boolean(provider.model) && (!draft.enabled || providerConfigured)
    && (availableChannel || canKeepUnavailableChannel) && agentName.test(draft.name) && Boolean(input.instructions) && validConnectors;

  async function runAction(change: NonNullable<typeof pending>, update: (signal: AbortSignal) => Promise<void>) {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setPending(change);
    setError("");
    setAvatarError("");
    onPendingChange(true);
    try {
      await update(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (change === "save") setError(messageForError(cause, "Could not save the agent."));
      else setAvatarError(cause instanceof AvatarPreparationError ? cause.message
        : messageForError(cause, change === "upload" ? "Could not upload the agent photo." : "Could not remove the agent photo."));
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
        if (change !== "save") requestAnimationFrame(() => avatarButton.current?.focus());
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    void runAction("save", async (signal) => {
      const { agent } = saved ? await api.updateBuiltInAgent(saved.id, input, signal) : await api.createBuiltInAgent(input, signal);
      if (signal.aborted) return;
      setDraft(draftFor(agent));
      nextConnectorKey.current = agent.connectors.length;
      onSaved(agent, `@${agent.name} saved.`);
    });
  }

  function updateAvatar(agent: BuiltInAgentConfig, file?: File) {
    void runAction(file ? "upload" : "remove", async (signal) => {
      const photo = file ? await prepareAvatar(file, signal) : undefined;
      signal.throwIfAborted();
      const { avatarId } = photo ? await api.uploadBuiltInAgentAvatar(agent.id, photo, signal)
        : await api.removeBuiltInAgentAvatar(agent.id, signal);
      if (!signal.aborted) onSaved({ ...agent, avatarId }, avatarId ? "Agent photo updated." : "Agent photo removed.");
    });
  }

  const channelOptions = settings.channels.map(({ id, name }) => ({ id, label: `#${name}` }));
  if (currentChannel && !settings.channels.some(({ id }) => id === currentChannel)) {
    channelOptions.unshift({ id: currentChannel, label: "Current channel (unavailable)" });
  }
  const providerOptions = settings.providers.map(({ kind, configured }) => ({
    id: kind, label: configured ? aiProviderLabels[kind] : `${aiProviderLabels[kind]} (setup required)`,
  }));
  return <form className="channel-form settings-panel-stack built-in-agent-form" onSubmit={submit}>
    <button type="button" className="text-button built-in-agent-back" disabled={Boolean(pending)} onClick={onBack}>
      <ChatIcon name="chevronDown" />Back to agents
    </button>
    {notice && <p className="members-notice" role="status">{notice}</p>}
    <fieldset disabled={Boolean(pending)}>
      <legend>{saved ? `Edit @${saved.name}` : "New channel agent"}</legend>
      {saved && <section className="profile-avatar-section built-in-agent-photo" aria-labelledby={id + "-photo"}>
        <Avatar name={saved.name} avatarId={saved.avatarId} kind="agent" />
        <div className="profile-avatar-controls">
          <h3 id={id + "-photo"}>Agent photo</h3>
          <p className="input-hint">PNG, JPEG, or WebP.</p>
          <input type="file" hidden ref={avatarInput} accept={avatarTypes.join(",")} aria-label="Agent photo file" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) updateAvatar(saved, file);
          }} />
          <div className="profile-avatar-buttons">
            <button type="button" className="secondary" ref={avatarButton} onClick={() => avatarInput.current?.click()}>
              {pending === "upload" ? "Uploading…" : saved.avatarId ? "Change photo" : "Upload photo"}
            </button>
            {saved.avatarId && <button type="button" className="text-button" onClick={() => updateAvatar(saved)}>
              {pending === "remove" ? "Removing…" : "Remove photo"}
            </button>}
          </div>
          {avatarError && <p className="form-error" role="alert">{avatarError}</p>}
        </div>
      </section>}
      <label htmlFor={id + "-handle"}>Mention name</label>
      <input id={id + "-handle"} ref={handle} autoCapitalize="none" spellCheck={false} placeholder="sales" required maxLength={40}
        value={draft.name} pattern={agentName.source} title="Use lowercase letters, numbers, and hyphens."
        onChange={(event) => edit({ name: event.currentTarget.value })} />
      <OptionPicker label="Channel" stacked options={channelOptions} value={draft.channelId} onChange={(channelId) => {
        edit({ channelId, connectors: draft.connectors.map((connector) => ({ ...connector, catalog: undefined,
          discovering: false, oauthFlowId: undefined, oauthPending: false, oauthReconnect: false, error: undefined })) });
      }} />
      {!availableChannel && draft.channelId && <p className="input-hint">Choose another channel or disable agent mentions.</p>}
      {!channelOptions.length && <p className="input-hint">You need a local channel you can manage to set up an agent.</p>}
      <label htmlFor={id + "-instructions"}>Instructions</label>
      <textarea id={id + "-instructions"} rows={3} value={draft.instructions} maxLength={8000} required
        onChange={(event) => edit({ instructions: event.currentTarget.value })} />
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.enabled} disabled={!providerConfigured && !draft.enabled}
          onChange={(event) => edit({ enabled: event.currentTarget.checked })} />
        Enable agent mentions in this channel
      </label>
    </fieldset>
    <fieldset disabled={Boolean(pending)}>
      <legend>Model provider</legend>
      <OptionPicker label="Provider" stacked options={providerOptions} value={provider.kind}
        onChange={(kind) => edit({ provider: { kind, model: "" } })} />
      {!providerConfigured && <p className="input-hint">Set up this provider under AI providers before enabling the agent.</p>}
      <label htmlFor={id + "-model"}>Model</label>
      <ProviderModelPicker key={provider.kind} id={id + "-model"} kind={provider.kind} configured={Boolean(providerConfigured)}
        value={draft.provider.model} readOnly={Boolean(pending)} onSessionExpired={onSessionExpired}
        onChange={(model) => edit({ provider: { kind: provider.kind, model } })} />
    </fieldset>
    <fieldset disabled={Boolean(pending)}>
      <legend>Tools</legend>
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.web} onChange={(event) => edit({ web: event.currentTarget.checked })} />
        Allow public web access
      </label>
      {draft.web && <p className="input-hint">Search and page reading use {aiProviderLabels[provider.kind]}.
        {provider.kind === "openai" && " Choose a model that supports web search."}</p>}
      {draft.connectors.length > 0 && <p className="input-hint">Choose up to {maxConnectorTools} read-only tools per server.
        Anyone who can read this channel, including guests, may see tool results in agent replies.</p>}
      {draft.connectors.map((connector, index) => <ConnectorEditor key={`${draft.channelId}:${connector.key}`}
        connector={connector} index={index} agentId={saved?.id} channelId={draft.channelId} availableChannel={availableChannel}
        duplicate={duplicateEndpoints.has(endpoints[index])} savedConnectors={savedConnectors} onSessionExpired={onSessionExpired}
        onRemove={() => edit({ connectors: draft.connectors.filter(({ key }) => key !== connector.key) })}
        onChange={(fields) => {
          setDraft((current) => current.channelId !== draft.channelId ? current : ({ ...current, connectors: current.connectors.map((candidate) =>
            candidate.key === connector.key ? { ...candidate, ...fields } : candidate) }));
          setError("");
        }} />)}
      <button type="button" className="secondary built-in-agent-add-connector" disabled={draft.connectors.length >= maxBuiltInAgentConnectors}
        onClick={() => edit({ connectors: [...draft.connectors, { key: nextConnectorKey.current++, url: "", token: "", auth: "oauth", tools: [] }] })}>
        <ChatIcon name="plus" />Add MCP server
      </button>
      {draft.connectors.length >= maxBuiltInAgentConnectors && <p className="input-hint">Maximum of {maxBuiltInAgentConnectors} MCP servers per agent.</p>}
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button type="submit" className="primary" disabled={!canSave || Boolean(pending)}>{pending === "save" ? "Saving…" : "Save agent"}</button>
  </form>;
}

export function WorkspaceBuiltInAgent({ onChanged, onPendingChange, onSessionExpired }: {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const [settings, setSettings] = useState<BuiltInAgentSettings>();
  const [selected, setSelected] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api.builtInAgentSettings(controller.signal).then((data) => {
      if (!controller.signal.aborted) setSettings(data);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load workspace agents."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function openEditor(agentId: string | null) {
    setNotice("");
    setSelected(agentId);
  }

  function returnToList(agentId: string | null) {
    setSelected(undefined);
    requestAnimationFrame(() => document.getElementById(`${id}-${agentId ?? "add"}`)?.focus());
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button className="secondary" type="button" onClick={() => { setError(""); setAttempt((count) => count + 1); }}>Try again</button>
  </div> : <p role="status">Loading workspace agents…</p>;

  if (selected !== undefined) return <AgentEditor key={selected ?? "new"} settings={settings}
    saved={settings.agents.find(({ id }) => id === selected)} notice={notice} onBack={() => { setNotice(""); returnToList(selected); }}
    onPendingChange={onPendingChange} onSessionExpired={onSessionExpired} onSaved={(agent, feedback) => {
      setSettings((previous) => previous && { ...previous,
        agents: [...previous.agents.filter(({ id }) => id !== agent.id), agent] });
      setNotice(feedback);
      setSelected(agent.id);
      onChanged();
    }} />;

  const agents = [...settings.agents].sort((left, right) => left.name.localeCompare(right.name));
  const channels = new Map(settings.channels.map(({ id, name }) => [id, name]));
  return <div className="settings-panel-stack">
    <div className="built-in-agent-directory-heading">
      <p className="input-hint">Set up agents that reply when mentioned in a channel.</p>
      <button id={id + "-add"} type="button" className="primary" disabled={!channels.size} onClick={() => openEditor(null)}>
        <ChatIcon name="plus" />Add agent
      </button>
    </div>
    {agents.length > 0 ? <ul className="built-in-agent-directory" aria-label="Workspace agents">
      {agents.map((agent) => {
        const channel = channels.get(agent.channelId);
        return <li key={agent.id}>
          <button id={`${id}-${agent.id}`} type="button" onClick={() => openEditor(agent.id)}>
            <Avatar kind="agent" name={agent.name} avatarId={agent.avatarId} />
            <span className="built-in-agent-row-label">
              <strong>@{agent.name}</strong>
              <small>{channel ? `#${channel}` : "Unavailable channel"}</small>
            </span>
            <small>{agent.enabled ? "Enabled" : "Disabled"}</small>
            <span className="built-in-agent-chevron"><ChatIcon name="chevronDown" /></span>
          </button>
        </li>;
      })}
    </ul> : <p className="input-hint">No agents yet.</p>}
    {!channels.size && <p className="input-hint">You need a local channel you can manage to add an agent.</p>}
  </div>;
}
