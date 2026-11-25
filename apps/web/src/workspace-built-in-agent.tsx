import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AiProviderKind, BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentConnectorTool, BuiltInAgentSettings } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ProviderModelPicker } from "./provider-model-picker";
import { OptionPicker } from "./search-channel-picker";
import { aiProviderLabels } from "./workspace-ai-providers";

type Provider = BuiltInAgentConfigInput["provider"];
const agentName = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const maxConnectorTools = 12;
type AgentDraft = Omit<BuiltInAgentConfigInput, "provider" | "connector"> & {
  provider: Provider;
  mcp: boolean;
  connector: { url: string; tools: string[]; token: string };
};

function draftFor(config: BuiltInAgentConfig | null, defaultProvider: AiProviderKind = "openai"): AgentDraft {
  return {
    name: config?.name ?? "",
    instructions: config?.instructions ?? "",
    channelId: config?.channelId ?? "",
    enabled: config?.enabled ?? false,
    web: config?.web ?? false,
    provider: { kind: config?.provider.kind ?? defaultProvider, model: config?.provider.model ?? "" },
    mcp: Boolean(config?.connector),
    connector: { url: config?.connector?.url ?? "", tools: config?.connector?.tools ?? [], token: "" },
  };
}

function normalizedEndpoint(value: string) {
  try {
    const url = new URL(value);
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

export function WorkspaceBuiltInAgent({ onChanged, onPendingChange, onSessionExpired }: {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const action = useRef<AbortController>(null);
  const discovery = useRef<AbortController>(null);
  const [settings, setSettings] = useState<BuiltInAgentSettings>();
  const [draft, setDraft] = useState<AgentDraft>(() => draftFor(null));
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [catalog, setCatalog] = useState<BuiltInAgentConnectorTool[]>();
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api.builtInAgentSettings(controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setSettings(data);
      setDraft(draftFor(data.config, data.providers.find(({ configured }) => configured)?.kind));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load workspace agent settings."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (action.current) {
      action.current.abort();
      onPendingChange(false);
    }
  }, [onPendingChange]);
  useEffect(() => () => discovery.current?.abort(), []);

  function edit(fields: Partial<AgentDraft>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError("");
    setNotice("");
  }

  function resetCatalog() {
    discovery.current?.abort();
    discovery.current = null;
    setCatalog(undefined);
    setDiscovering(false);
    setDiscoveryError("");
  }

  const provider = { kind: draft.provider.kind, model: draft.provider.model.trim() };
  const providerConfigured = settings?.providers.some(({ kind, configured }) => kind === provider.kind && configured);
  const connectorEndpoint = normalizedEndpoint(draft.connector.url);
  const savedConnector = settings?.config?.connector;
  const hasSavedEndpoint = Boolean(savedConnector && connectorEndpoint === savedConnector.url);
  const hasToken = hasSavedEndpoint && savedConnector?.hasToken;
  const tools = draft.connector.tools;
  const availableChannel = settings?.channels.some(({ id }) => id === draft.channelId);
  const currentChannel = settings?.config?.channelId;
  const canKeepUnavailableChannel = !draft.enabled && currentChannel === draft.channelId;
  const allowedTools = catalog
    ? catalog.filter(({ readOnly }) => readOnly).map(({ name }) => name)
    : hasSavedEndpoint && !draft.connector.token ? savedConnector?.tools ?? [] : [];
  const validTools = tools.length > 0 && tools.length <= maxConnectorTools && tools.every((tool) => allowedTools.includes(tool));
  const changed = !settings?.config || JSON.stringify(draft) !== JSON.stringify(draftFor(settings.config));
  const canSave = changed && Boolean(provider.model) && (!draft.enabled || providerConfigured)
    && (availableChannel || canKeepUnavailableChannel)
    && agentName.test(draft.name) && Boolean(draft.instructions.trim())
    && (!draft.mcp || (connectorEndpoint && validTools && !discovering));

  async function loadTools() {
    if (!connectorEndpoint || !availableChannel || discovery.current) return;
    const controller = new AbortController();
    discovery.current = controller;
    setDiscovering(true);
    setDiscoveryError("");
    try {
      const { tools: connectorTools } = await api.builtInAgentConnectorTools({
        channelId: draft.channelId, url: connectorEndpoint, token: draft.connector.token || undefined,
      }, controller.signal);
      if (!controller.signal.aborted) setCatalog(connectorTools);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setCatalog(undefined);
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setDiscoveryError("Could not load tools. Check the server URL and token, then try again.");
    } finally {
      if (discovery.current === controller) {
        discovery.current = null;
        setDiscovering(false);
      }
    }
  }

  function setToolSelected(name: string, enabled: boolean) {
    const selection = enabled ? [...tools, name] : tools.filter((tool) => tool !== name);
    edit({ connector: { ...draft.connector, tools: selection } });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (action.current || !canSave) return;
    const controller = new AbortController();
    action.current = controller;
    setPending(true);
    setError("");
    setNotice("");
    onPendingChange(true);
    try {
      const { name, instructions, channelId, enabled, web } = draft;
      const connector = draft.mcp ? { ...draft.connector, url: draft.connector.url.trim(), tools,
        token: draft.connector.token || undefined } : undefined;
      const updated = await api.saveBuiltInAgent({ name, instructions: instructions.trim(), channelId, enabled, provider, web, connector },
        controller.signal);
      if (controller.signal.aborted) return;
      setSettings(updated);
      setDraft(draftFor(updated.config));
      setNotice(updated.config?.enabled ? `@${name} is available in the channel.` : "Agent settings saved.");
      onChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save the agent."));
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button className="secondary" type="button" onClick={() => { setError(""); setAttempt((count) => count + 1); }}>Try again</button>
  </div> : <p role="status">Loading built-in agent settings…</p>;
  if (settings.restricted) return <p className="input-hint">The workspace agent is in a channel you don’t manage.</p>;

  const channelOptions = settings.channels.map(({ id, name }) => ({ id, label: `#${name}` }));
  if (currentChannel && !settings.channels.some(({ id }) => id === currentChannel)) {
    channelOptions.unshift({ id: currentChannel, label: "Current channel (unavailable)" });
  }
  const providerOptions = settings.providers.map(({ kind, configured }) => ({
    id: kind, label: configured ? aiProviderLabels[kind] : `${aiProviderLabels[kind]} (setup required)`,
  }));
  return <form className="channel-form settings-panel-stack built-in-agent-form" onSubmit={submit}>
    <fieldset disabled={pending}>
      <legend>Channel agent</legend>
      <label htmlFor={id + "-handle"}>Mention name</label>
      <input id={id + "-handle"} autoCapitalize="none" spellCheck={false} placeholder="sales" required maxLength={40}
        value={draft.name} pattern="[a-z0-9](?:[a-z0-9\\x2d]{0,38}[a-z0-9])?" title="Use lowercase letters, numbers, and hyphens."
        onChange={(event) => edit({ name: event.currentTarget.value })} />
      <OptionPicker label="Channel" stacked options={channelOptions} value={draft.channelId} onChange={(channelId) => {
        resetCatalog();
        edit({ channelId });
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
    <fieldset disabled={pending}>
      <legend>Model provider</legend>
      <OptionPicker label="Provider" stacked options={providerOptions} value={provider.kind}
        onChange={(kind) => edit({ provider: { kind, model: "" } })} />
      {!providerConfigured && <p className="input-hint">Set up this provider under AI providers before enabling the agent.</p>}
      <label htmlFor={id + "-model"}>Model</label>
      <ProviderModelPicker key={provider.kind} id={id + "-model"} kind={provider.kind} configured={Boolean(providerConfigured)}
        value={draft.provider.model} readOnly={pending} onSessionExpired={onSessionExpired}
        onChange={(model) => edit({ provider: { kind: provider.kind, model } })} />
    </fieldset>
    <fieldset disabled={pending}>
      <legend>Tools</legend>
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.web} onChange={(event) => edit({ web: event.currentTarget.checked })} />
        Allow public web access
      </label>
      {draft.web && <p className="input-hint">Search and page reading use {aiProviderLabels[provider.kind]}.
        {provider.kind === "openai" && " Choose a model that supports web search."}</p>}
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.mcp} onChange={(event) => {
          resetCatalog();
          edit({ mcp: event.currentTarget.checked });
        }} />
        Connect an MCP server
      </label>
      {draft.mcp && <>
        <label htmlFor={id + "-mcp-url"}>MCP server HTTPS URL</label>
        <input id={id + "-mcp-url"} type="url" maxLength={2048} required value={draft.connector.url}
          aria-invalid={Boolean(draft.connector.url && !connectorEndpoint)}
          onChange={(event) => {
            const url = event.currentTarget.value;
            const endpoint = normalizedEndpoint(url);
            if (endpoint !== connectorEndpoint) resetCatalog();
            const connector = endpoint === connectorEndpoint ? { ...draft.connector, url }
              : { url, token: "", tools: savedConnector?.url === endpoint ? savedConnector?.tools ?? [] : [] };
            edit({ connector });
          }} />
        <label htmlFor={id + "-mcp-token"}>Bearer token (optional)</label>
        <input id={id + "-mcp-token"} type="password" autoComplete="new-password" maxLength={4096}
          placeholder={hasToken ? "Saved. Enter a new token to replace it." : undefined} value={draft.connector.token}
          onChange={(event) => {
            resetCatalog();
            edit({ connector: { ...draft.connector, token: event.currentTarget.value } });
          }} />
        <div className="connector-tool-header">
          <h4 id={id + "-mcp-tools"}>Allowed tools</h4>
          <button type="button" className="secondary" disabled={discovering || !connectorEndpoint || !availableChannel}
            onClick={loadTools}>{discovering ? "Loading tools…" : catalog ? "Refresh tools" : "Load tools"}</button>
        </div>
        <p className="input-hint">Choose up to {maxConnectorTools} tools marked read-only. Anyone who can read this channel, including guests, may see tool results in agent replies.</p>
        {discoveryError && <p className="form-error" role="alert">{discoveryError}</p>}
        {discovering && <span className="sr-only" role="status">Loading MCP tools</span>}
        {catalog?.length === 0 && <p className="input-hint" role="status">This server returned no tools.</p>}
        {catalog?.length ? <p className="input-hint" aria-live="polite">{tools.length} of {maxConnectorTools} tools selected</p> : null}
        <ConnectorToolChoices labelId={id + "-mcp-tools"} catalog={catalog} selection={tools} onSelect={setToolSelected} />
      </>}
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="members-notice" role="status">{notice}</p>}
    <button type="submit" className="primary" disabled={!canSave || pending}>{pending ? "Saving…" : "Save agent"}</button>
  </form>;
}
