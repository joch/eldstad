import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentSettings } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { OptionPicker } from "./search-channel-picker";

const providers = [
  { id: "openai", label: "OpenAI Direct", baseUrl: "https://api.openai.com/v1" },
  { id: "opper", label: "Opper", baseUrl: "https://api.opper.ai/v3/compat" },
] as const;

type Provider = BuiltInAgentConfigInput["provider"];
const agentName = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const mcpToolName = /^[a-zA-Z0-9_.-]{1,64}$/;
type AgentDraft = Omit<BuiltInAgentConfigInput, "provider" | "connector"> & {
  provider: Provider;
  mcp: boolean;
  connector: { url: string; tools: string; token: string };
};

function draftFor(config: BuiltInAgentConfig | null): AgentDraft {
  return {
    name: config?.name ?? "",
    instructions: config?.instructions ?? "",
    channelId: config?.channelId ?? "",
    enabled: config?.enabled ?? false,
    web: config?.web ?? false,
    provider: { kind: config?.provider.kind ?? "openai", baseUrl: config?.provider.baseUrl ?? providers[0].baseUrl,
      model: config?.provider.model ?? "" },
    mcp: Boolean(config?.connector),
    connector: { url: config?.connector?.url ?? "", tools: config?.connector?.tools.join("\n") ?? "", token: "" },
  };
}

function normalizedEndpoint(value: string, base = false) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !/[?#]/.test(url.href)) {
      return base ? url.href.replace(/\/$/, "") : url.href;
    }
  } catch {
    return undefined;
  }
}

export function WorkspaceBuiltInAgent({ onChanged, onPendingChange, onSessionExpired }: {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const action = useRef<AbortController>(null);
  const [settings, setSettings] = useState<BuiltInAgentSettings>();
  const [draft, setDraft] = useState<AgentDraft>(() => draftFor(null));
  const [pending, setPending] = useState<"test" | "save">();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [connection, setConnection] = useState<{ ok: boolean; message: string }>();

  useEffect(() => {
    const controller = new AbortController();
    api.builtInAgentSettings(controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setSettings(data);
      setDraft(draftFor(data.config));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load built-in agent settings."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (action.current) {
      action.current.abort();
      onPendingChange(false);
    }
  }, [onPendingChange]);

  function edit(fields: Partial<AgentDraft>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError("");
    setNotice("");
    if (fields.provider) setConnection(undefined);
  }

  const provider = { ...draft.provider, baseUrl: draft.provider.baseUrl.trim(), model: draft.provider.model.trim() };
  const providerEndpoint = normalizedEndpoint(provider.baseUrl, true);
  const connectorEndpoint = normalizedEndpoint(draft.connector.url);
  const savedProvider = settings?.config?.provider;
  const savedConnector = settings?.config?.connector;
  const hasApiKey = savedProvider?.hasApiKey && provider.kind === savedProvider.kind
    && providerEndpoint === savedProvider.baseUrl;
  const hasToken = savedConnector?.hasToken && connectorEndpoint === savedConnector.url;
  const canTest = Boolean(provider.model && providerEndpoint && (provider.apiKey || hasApiKey));
  const tools = [...new Set(draft.connector.tools.split(/[\s,]+/).filter(Boolean))];
  const availableChannel = settings?.channels.some(({ id }) => id === draft.channelId);
  const currentChannel = settings?.config?.channelId;
  const canKeepUnavailableChannel = !draft.enabled && currentChannel === draft.channelId;
  const validTools = tools.length > 0 && tools.length <= 12 && tools.every((tool) => mcpToolName.test(tool));
  const changed = !settings?.config || JSON.stringify(draft) !== JSON.stringify(draftFor(settings.config));
  const canSave = changed && canTest && (availableChannel || canKeepUnavailableChannel)
    && agentName.test(draft.name) && Boolean(draft.instructions.trim())
    && (!draft.mcp || (connectorEndpoint && validTools));

  async function submit(mode: "test" | "save") {
    if (action.current || !(mode === "test" ? canTest : canSave)) return;
    const controller = new AbortController();
    action.current = controller;
    setPending(mode);
    setError("");
    setNotice("");
    onPendingChange(true);
    try {
      if (mode === "test") {
        setConnection(undefined);
        await api.testBuiltInAgentProvider(provider, controller.signal);
        if (!controller.signal.aborted) setConnection({ ok: true, message: "The model completed a tool call." });
      } else {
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
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (mode === "test") setConnection({ ok: false, message: messageForError(cause, "Could not verify the model connection.") });
      else setError(messageForError(cause, "Could not save the agent."));
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
      }
    }
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button className="secondary" type="button" onClick={() => { setError(""); setAttempt((count) => count + 1); }}>Try again</button>
  </div> : <p role="status">Loading built-in agent settings…</p>;
  if (settings.restricted) return <p className="input-hint">The workspace agent is in a channel you don’t manage.</p>;

  const disabled = Boolean(pending);
  const channelOptions = settings.channels.map(({ id, name }) => ({ id, label: `#${name}` }));
  if (currentChannel && !settings.channels.some(({ id }) => id === currentChannel)) {
    channelOptions.unshift({ id: currentChannel, label: "Current channel (unavailable)" });
  }
  return <form className="channel-form settings-panel-stack built-in-agent-form" onSubmit={(event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit("save");
  }}>
    <fieldset disabled={disabled}>
      <legend>Channel agent</legend>
      <label htmlFor={id + "-handle"}>Mention name</label>
      <input id={id + "-handle"} autoCapitalize="none" spellCheck={false} placeholder="sales" required maxLength={40}
        value={draft.name} pattern="[a-z0-9](?:[a-z0-9\\x2d]{0,38}[a-z0-9])?" title="Use lowercase letters, numbers, and hyphens."
        onChange={(event) => edit({ name: event.currentTarget.value })} />
      <OptionPicker label="Channel" stacked options={channelOptions}
        value={draft.channelId} onChange={(channelId) => edit({ channelId })} />
      {!availableChannel && draft.channelId && <p className="input-hint">Choose another channel or disable agent mentions.</p>}
      {!channelOptions.length && <p className="input-hint">You need a local channel you can manage to set up an agent.</p>}
      <label htmlFor={id + "-instructions"}>Instructions</label>
      <textarea id={id + "-instructions"} rows={3} value={draft.instructions} maxLength={8000} required
        onChange={(event) => edit({ instructions: event.currentTarget.value })} />
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.enabled} onChange={(event) => edit({ enabled: event.currentTarget.checked })} />
        Enable agent mentions in this channel
      </label>
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>Model provider</legend>
      <OptionPicker label="Provider" stacked options={providers} value={provider.kind} onChange={(kind) => {
        const baseUrl = providers.find(({ id }) => id === kind)!.baseUrl;
        edit({ provider: { kind, baseUrl, model: "" } });
      }} />
      <label htmlFor={id + "-model"}>Model</label>
      <input id={id + "-model"} autoCapitalize="none" spellCheck={false} required maxLength={200} value={draft.provider.model}
        onChange={(event) => edit({ provider: { ...draft.provider, model: event.currentTarget.value } })} />
      <label htmlFor={id + "-base-url"}>HTTPS base URL</label>
      <input id={id + "-base-url"} type="url" required maxLength={2048} value={draft.provider.baseUrl}
        aria-invalid={Boolean(provider.baseUrl && !providerEndpoint)}
        onChange={(event) => edit({ provider: { ...draft.provider, baseUrl: event.currentTarget.value, apiKey: undefined } })} />
      <label htmlFor={id + "-key"}>API key</label>
      <input id={id + "-key"} type="password" autoComplete="new-password" required={!hasApiKey} maxLength={4096}
        value={provider.apiKey ?? ""} placeholder={hasApiKey ? "Saved. Enter a new key to replace it." : undefined}
        onChange={(event) => edit({ provider: { ...draft.provider, apiKey: event.currentTarget.value || undefined } })} />
      <div className="built-in-agent-test">
        <button type="button" className="secondary" disabled={!canTest || disabled} onClick={() => void submit("test")}>
          {pending === "test" ? "Testing…" : "Test connection"}
        </button>
        {connection && <p className={connection.ok ? "input-hint" : "form-error"}
          role={connection.ok ? "status" : "alert"}>{connection.message}</p>}
      </div>
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>Tools</legend>
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.web} onChange={(event) => edit({ web: event.currentTarget.checked })} />
        Allow public web access
      </label>
      {draft.web && <p className="input-hint">{settings.webSearchAvailable
        ? "The agent can search the public web and open public pages."
        : "The agent can open public pages. Web search also requires a server search key."}</p>}
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.mcp} onChange={(event) => edit({ mcp: event.currentTarget.checked })} />
        Connect a read-only MCP server
      </label>
      {draft.mcp && <>
        <label htmlFor={id + "-mcp-url"}>MCP server HTTPS URL</label>
        <input id={id + "-mcp-url"} type="url" maxLength={2048} required value={draft.connector.url}
          aria-invalid={Boolean(draft.connector.url && !connectorEndpoint)}
          onChange={(event) => edit({ connector: { ...draft.connector, url: event.currentTarget.value, token: "" } })} />
        <label htmlFor={id + "-mcp-tools"}>Allowed tool names</label>
        <textarea id={id + "-mcp-tools"} rows={2} required aria-describedby={id + "-tools-hint"} value={draft.connector.tools}
          onChange={(event) => edit({ connector: { ...draft.connector, tools: event.currentTarget.value } })} />
        <p id={id + "-tools-hint"} className="input-hint">Enter up to 12 read-only tool names, one per line. Everyone who can read the channel, including guests, may see results in agent replies.</p>
        <label htmlFor={id + "-mcp-token"}>Bearer token (optional)</label>
        <input id={id + "-mcp-token"} type="password" autoComplete="new-password" maxLength={4096}
          placeholder={hasToken ? "Saved. Enter a new token to replace it." : undefined} value={draft.connector.token}
          onChange={(event) => edit({ connector: { ...draft.connector, token: event.currentTarget.value } })} />
      </>}
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="members-notice" role="status">{notice}</p>}
    <button type="submit" className="primary" disabled={!canSave || disabled}>{pending === "save" ? "Saving…" : "Save agent"}</button>
  </form>;
}
