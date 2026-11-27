import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { maxBuiltInAgentConnectors } from "@eldstad/protocol";
import type { BuiltInAgentConfig, BuiltInAgentConnectorInput, BuiltInAgentConnectorTool } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChatIcon } from "./chat-icons";
import { OptionPicker } from "./search-channel-picker";

export const maxConnectorTools = 12;
export type SavedConnector = BuiltInAgentConfig["connectors"][number];
type ConnectorAuth = NonNullable<BuiltInAgentConnectorInput["auth"]>;
const connectorAuthOptions: { id: ConnectorAuth; label: string }[] = [
  { id: "oauth", label: "OAuth" },
  { id: "bearer", label: "Bearer token" },
  { id: "none", label: "No authentication" },
];
const oauthCheckInterval = 2_500;
type OAuthConsent = { flowId: string; authorizationUrl: string; opened: boolean };
export type ConnectorDraft = {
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

type ConnectorScope = { kind: "personal" } | { kind: "channel"; channelId: string; agentId?: string };

function savedAuth(connector: SavedConnector): ConnectorAuth {
  if (connector.oauthStatus) return "oauth";
  return connector.hasToken ? "bearer" : "none";
}

export function connectorDrafts(connectors: readonly SavedConnector[]): ConnectorDraft[] {
  return connectors.map((connector, key) => ({
    key, url: connector.url, tools: connector.tools, token: "", auth: savedAuth(connector),
  }));
}

export function connectorDraftState(drafts: ConnectorDraft[], saved: readonly SavedConnector[]) {
  const savedConnectors = new Map(saved.map((connector) => [connector.url, connector]));
  const endpoints = drafts.map(({ url }) => normalizedEndpoint(url));
  const duplicateEndpoints = new Set(endpoints.filter((url, index) => url && endpoints.indexOf(url) !== index));
  const valid = drafts.length <= maxBuiltInAgentConnectors && duplicateEndpoints.size === 0
    && drafts.every(({ auth, token, tools, catalog, discovering, oauthFlowId, oauthPending }, index) => {
      const endpoint = endpoints[index];
      if (!endpoint || discovering || oauthPending || tools.length === 0 || tools.length > maxConnectorTools) return false;
      const previous = savedConnectors.get(endpoint);
      const unchangedAuth = previous && savedAuth(previous) === auth && !token && !oauthFlowId;
      const allowedTools = catalog ? catalog.filter(({ readOnly }) => readOnly).map(({ name }) => name)
        : unchangedAuth ? previous.tools : [];
      return tools.every((tool) => allowedTools.includes(tool));
    });
  const input: BuiltInAgentConnectorInput[] = drafts.map(({ url, auth, token, tools, oauthFlowId }, index) => ({
    url: endpoints[index] ?? url, tools, auth,
    ...(auth === "bearer" && token && { token }),
    ...(auth === "oauth" && oauthFlowId && { oauthFlowId }),
  }));
  const unchanged = JSON.stringify(input) === JSON.stringify(saved.map((connector) => ({
    url: connector.url, tools: connector.tools, auth: savedAuth(connector),
  })));
  return { savedConnectors, endpoints, duplicateEndpoints, valid, input, unchanged };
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

function ConnectorEditor({ connector, index, scope, available, duplicate, savedConnectors, onChange, onRemove,
  onSessionExpired }: {
  connector: ConnectorDraft;
  index: number;
  scope: ConnectorScope;
  available: boolean;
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
  const canReachConnector = Boolean(endpoint && available && !duplicate);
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
      const flow = scope.kind === "personal"
        ? await api.startPersonalAgentConnectorOAuth({ url: endpoint }, controller.signal)
        : await api.startBuiltInAgentConnectorOAuth({ agentId: scope.agentId, channelId: scope.channelId, url: endpoint }, controller.signal);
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
        const checkStatus = scope.kind === "personal" ? api.personalAgentConnectorOAuthStatus : api.builtInAgentConnectorOAuthStatus;
        const { status } = await checkStatus(flowId, controller.signal);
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
  }, [consent, scope.kind]);

  async function loadTools(completedFlow?: string) {
    if (!endpoint || !(completedFlow ? canReachConnector : canLoadTools) || request.current) return;
    const activeFlow = completedFlow ?? oauthFlowId;
    const controller = new AbortController();
    request.current = controller;
    onChange({ discovering: true, error: undefined });
    try {
      const input = { url: endpoint, auth,
        ...(auth === "oauth" && activeFlow && { oauthFlowId: activeFlow }),
        ...(auth === "bearer" && connector.token && { token: connector.token }),
      };
      const data = scope.kind === "personal"
        ? await api.personalAgentConnectorTools(input, controller.signal)
        : await api.builtInAgentConnectorTools({ ...input, agentId: scope.agentId, channelId: scope.channelId }, controller.signal);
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
        {reconnect ? "Reconnect required." : oauthFlowId ? "Connected. Save to use this connection." : "Connected."}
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

export function AgentConnectorFields({ scope, available, connectors, draftState, onChange, onSessionExpired }: {
  scope: ConnectorScope;
  available: boolean;
  connectors: ConnectorDraft[];
  draftState: ReturnType<typeof connectorDraftState>;
  onChange: (update: (current: ConnectorDraft[]) => ConnectorDraft[]) => void;
  onSessionExpired: () => void;
}) {
  const nextKey = useRef(Math.max(-1, ...connectors.map(({ key }) => key)) + 1);
  const { savedConnectors, endpoints, duplicateEndpoints } = draftState;
  const canAdd = connectors.length < maxBuiltInAgentConnectors;

  function add() {
    const key = nextKey.current++;
    onChange((current) => [...current, { key, url: "", token: "", auth: "oauth", tools: [] }]);
  }

  return <>
    {connectors.map((connector, index) => <ConnectorEditor key={connector.key}
      connector={connector} index={index} scope={scope} available={available}
      duplicate={duplicateEndpoints.has(endpoints[index])} savedConnectors={savedConnectors} onSessionExpired={onSessionExpired}
      onRemove={() => onChange((current) => current.filter(({ key }) => key !== connector.key))}
      onChange={(fields) => onChange((current) => current.map((candidate) =>
        candidate.key === connector.key ? { ...candidate, ...fields } : candidate))} />)}
    <button type="button" className="secondary built-in-agent-add-connector" disabled={!canAdd} onClick={add}>
      <ChatIcon name="plus" />Add MCP server
    </button>
    {!canAdd && <p className="input-hint">Maximum of {maxBuiltInAgentConnectors} MCP servers per agent.</p>}
  </>;
}
