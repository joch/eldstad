import { useEffect, useId, useRef, useState } from "react";
import type { AgentChannelSelection, AgentOAuthGrant, ChatChannel, ManagedAgentConnection, ManagedAgentCredentials } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { AgentChannelPicker, type AgentChannelOption } from "./agent-channel-picker";
import { agentOAuthPermissionLabels } from "./agent-oauth-permissions";
import { useTimeFormatters } from "./time-format";

type ChannelSelection = Required<AgentChannelSelection>;

type Editor =
  | { kind: "create"; access: ChannelSelection }
  | { kind: "channels"; agent: ManagedAgentConnection; access: ChannelSelection }
  | { kind: "revoke"; agent: ManagedAgentConnection }
  | { kind: "revokeOAuth"; grant: AgentOAuthGrant };

type Change =
  | { kind: "create"; name: string; access: ChannelSelection }
  | { kind: "channels"; agent: ManagedAgentConnection; access: ChannelSelection }
  | { kind: "rotate" | "revoke"; agent: ManagedAgentConnection }
  | { kind: "revokeOAuth"; grant: AgentOAuthGrant };

function AgentChannelAccessPicker({ options, value, onChange, pending, focusSearch }: {
  options: AgentChannelOption[];
  value: ChannelSelection;
  onChange: (value: ChannelSelection) => void;
  pending: boolean;
  focusSearch?: boolean;
}) {
  const descriptionId = useId();
  return <>
    <div>
      <label className="agent-channel-option">
        <input type="checkbox" checked={value.allPublicChannels} disabled={pending} aria-describedby={descriptionId}
          onChange={(event) => onChange({ ...value, allPublicChannels: event.currentTarget.checked })} />
        <span>All public channels</span>
      </label>
      <p id={descriptionId} className="input-hint">Includes current and future public channels in this workspace that you can access. Select private channels individually.</p>
    </div>
    <AgentChannelPicker options={options} value={value.channelIds}
      onChange={(channelIds) => onChange({ ...value, channelIds })} pending={pending} focusSearch={focusSearch}
      legend={value.allPublicChannels ? "Individual channel grants" : "Channel access"} />
  </>;
}

export function AgentsPreference({ channels, archivedChannels, onPendingChange, onSessionExpired }: {
  channels: ChatChannel[];
  archivedChannels: ChatChannel[];
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const { dateTime } = useTimeFormatters();
  const headingId = useId();
  const nameId = useId();
  const credentialsId = useId();
  const lifetime = useRef<AbortController | null>(null);
  const mutationInFlight = useRef(false);
  const editorOpener = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const credentialsHeading = useRef<HTMLHeadingElement>(null);
  const [agents, setAgents] = useState<ManagedAgentConnection[]>();
  const [mcpUrl, setMcpUrl] = useState("");
  const [loadError, setLoadError] = useState("");
  const [grants, setGrants] = useState<AgentOAuthGrant[]>([]);
  const [grantsError, setGrantsError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [credentials, setCredentials] = useState<ManagedAgentCredentials>();
  const [announcement, setAnnouncement] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [editor, setEditor] = useState<Editor>();

  const channelOptions = channels.map(({ id, name, visibility }) => ({
    id, label: `#${name}`, detail: visibility === "private" ? "Private" : undefined,
  })).sort((a, b) => a.label.localeCompare(b.label));
  const activeOptions = new Map(channelOptions.map((option) => [option.id, option]));
  const archivedOptions = new Map(archivedChannels.map(({ id, name }) => [id, { id, label: `#${name}`, detail: "Archived" }]));

  function existingOption(id: string): AgentChannelOption {
    return activeOptions.get(id) ?? archivedOptions.get(id) ?? { id, label: "Unavailable channel" };
  }

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      if (mutationInFlight.current) onPendingChange(false);
    };
  }, [onPendingChange]);

  useEffect(() => {
    const controller = new AbortController();
    api.agents(controller.signal).then(({ agents: list, mcpUrl }) => {
      if (controller.signal.aborted) return;
      setMcpUrl(mcpUrl);
      setAgents(list);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load your agents. Try again."));
    });
    return () => controller.abort();
  }, [loadAttempt, onSessionExpired]);

  useEffect(() => {
    const controller = new AbortController();
    api.agentOAuthGrants(controller.signal).then(({ grants: connections }) => {
      if (!controller.signal.aborted) setGrants(connections);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setGrantsError(messageForError(cause, "Could not load OAuth connections. Try again."));
    });
    return () => controller.abort();
  }, [loadAttempt, onSessionExpired]);

  const editorKind = editor?.kind;
  useEffect(() => {
    if (editorKind === "create") nameField.current?.focus();
    if (editorKind === "revoke" || editorKind === "revokeOAuth") cancelButton.current?.focus();
  }, [editorKind]);

  function openEditor(next: Editor, opener: HTMLButtonElement) {
    editorOpener.current = opener;
    setError("");
    setEditor(next);
  }

  function closeEditor() {
    setEditor(undefined);
    setName("");
    setError("");
    requestAnimationFrame(() => editorOpener.current?.focus());
  }

  function replaceAgent(updated: ManagedAgentConnection) {
    setAgents((list = []) => list.map((agent) => agent.id === updated.id ? updated : agent));
  }

  async function changeConnection(change: Change, trigger?: HTMLButtonElement) {
    const signal = lifetime.current?.signal;
    if (!signal || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setPending(true);
    onPendingChange(true);
    setError("");
    setCopyStatus("");
    setAnnouncement("");
    try {
      if (change.kind === "channels") {
        const { agent } = await api.updateAgentChannels(change.agent.id, change.access, signal);
        if (signal.aborted) return;
        replaceAgent(agent);
        closeEditor();
        setAnnouncement(`Channel access updated for ${agent.name}.`);
        return;
      }

      if (change.kind === "revokeOAuth") {
        await api.revokeAgentOAuthGrant(change.grant.id, signal);
        if (signal.aborted) return;
        const agentRow = editorOpener.current?.closest(".agent-list > li");
        setGrants((list) => list.filter(({ id }) => id !== change.grant.id));
        setEditor(undefined);
        setAnnouncement(`Disconnected ${change.grant.clientName}.`);
        requestAnimationFrame(() => agentRow?.querySelector<HTMLButtonElement>("[data-agent-edit]")?.focus());
        return;
      }

      if (change.kind === "revoke") {
        await api.revokeAgent(change.agent.id, signal);
        if (signal.aborted) return;
        const row = editorOpener.current?.closest(".agent-list-row");
        replaceAgent({ ...change.agent, revokedAt: new Date().toISOString() });
        setCredentials((issued) => issued?.agent.id === change.agent.id ? undefined : issued);
        setEditor(undefined);
        setAnnouncement(`Token revoked for ${change.agent.name}.`);
        requestAnimationFrame(() => {
          row?.querySelector<HTMLButtonElement>("[data-agent-token]")?.focus();
        });
        return;
      }

      const issued = change.kind === "create"
        ? await api.createAgent(change.name, change.access, signal)
        : await api.rotateAgent(change.agent.id, signal);
      if (signal.aborted) return;
      if (change.kind === "create") {
        setAgents((list = []) => [...list, issued.agent]);
        setEditor(undefined);
        setName("");
      } else replaceAgent(issued.agent);
      setCredentials(issued);
      requestAnimationFrame(() => credentialsHeading.current?.focus());
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else {
        setError(messageForError(cause, "Could not update this agent. Try again."));
        if (trigger) requestAnimationFrame(() => trigger.focus());
      }
    } finally {
      mutationInFlight.current = false;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  async function copy(value: string, label: string, fieldId: string) {
    const signal = lifetime.current?.signal;
    try {
      await navigator.clipboard.writeText(value);
      if (!signal?.aborted) setCopyStatus(`Copied ${label}.`);
    } catch {
      const field = document.getElementById(fieldId);
      if (signal?.aborted || !(field instanceof HTMLInputElement)) return;
      field.focus();
      field.select();
      setCopyStatus(`Copy the selected ${label} manually.`);
    }
  }

  const createAccess = editor?.kind === "create"
    ? { ...editor.access, channelIds: editor.access.channelIds.filter((id) => activeOptions.has(id)) } : undefined;
  const canCreate = Boolean(name.trim() && (createAccess?.allPublicChannels || createAccess?.channelIds.length));
  const actionsDisabled = pending || Boolean(editor);

  return <div className="settings-panel-stack" onKeyDown={(event) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || !editor) return;
    event.preventDefault();
    event.stopPropagation();
    if (!pending) closeEditor();
  }}>
    {loadError ? <div className="agent-list-error">
      <p role="alert" className="form-error">{loadError}</p>
      <button type="button" className="secondary" onClick={() => {
        setLoadError("");
        setLoadAttempt((attempt) => attempt + 1);
      }}>Try again</button>
    </div> : agents ? <>
      <div className="agents-heading">
        <div>
          <h3 id={headingId}>Your agents</h3>
          <p className="input-hint">Connect an agent you already use and choose the channels it can access.</p>
        </div>
        <button type="button" className="primary" disabled={actionsDisabled}
          onClick={(event) => openEditor({ kind: "create", access: { channelIds: [], allPublicChannels: false } }, event.currentTarget)}>Add agent</button>
      </div>
      {editor?.kind === "create" && createAccess && <form className="agent-form agent-editor" aria-label="Add an agent" onSubmit={(event) => {
        event.preventDefault();
        if (canCreate) void changeConnection({ kind: "create", name: name.trim(), access: createAccess });
      }}>
        <label htmlFor={nameId}>Agent name</label>
        <input className="agent-name-field" id={nameId} ref={nameField} value={name} type="text"
          placeholder="My Codex" autoComplete="off" maxLength={80} required readOnly={pending}
          onChange={(event) => setName(event.currentTarget.value)} />
        <AgentChannelAccessPicker options={channelOptions} value={createAccess}
          onChange={(access) => setEditor({ ...editor, access })} pending={pending} />
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="agent-row-actions">
          <button type="button" className="secondary" disabled={pending} onClick={closeEditor}>Cancel</button>
          <button type="submit" className="primary" disabled={pending || !canCreate}>
            {pending ? "Creating…" : "Create agent"}
          </button>
        </div>
      </form>}
      {!editor && error && <p className="form-error" role="alert">{error}</p>}
      <p className="sr-only" role="status">{announcement}</p>
      {!editor && <section className="agent-credentials" aria-labelledby={`${credentialsId}-oauth`}>
        <h4 id={`${credentialsId}-oauth`}>Connect ChatGPT with OAuth</h4>
        <p>In ChatGPT developer mode, create a private app using this MCP URL. Choose OAuth and Client ID Metadata Document (CIMD).
          Sign in to Eldstad and choose an agent and its permissions.</p>
        <div className="agent-input-row">
          <input id={`${credentialsId}-mcp-url`} aria-label="MCP URL" value={mcpUrl} type="text" readOnly spellCheck={false} />
          <button type="button" className="secondary" disabled={pending}
            onClick={() => void copy(mcpUrl, "URL", `${credentialsId}-mcp-url`)}>Copy URL</button>
        </div>
        {mcpUrl.startsWith("http:") && <p>ChatGPT needs a reachable HTTPS address. This local URL is for testing only.</p>}
        {copyStatus && <p role="status">{copyStatus}</p>}
      </section>}
      {credentials && <section className="agent-credentials" aria-labelledby={credentialsId}>
        <h4 id={credentialsId} ref={credentialsHeading} tabIndex={-1}>Bearer token for {credentials.agent.name}</h4>
        <p>ChatGPT uses OAuth. Keep this token private. Copy it now only if another client needs it.</p>
        <div className="agent-input-row">
          <input id={`${credentialsId}-bearer-token`} aria-label="Bearer token" value={credentials.token} type="text" readOnly autoComplete="off" spellCheck={false} />
          <button type="button" className="secondary" disabled={pending}
            onClick={() => void copy(credentials.token, "token", `${credentialsId}-bearer-token`)}>Copy token</button>
        </div>
      </section>}
      {grantsError && <div className="agent-list-error">
        <p role="alert" className="form-error">{grantsError}</p>
        <button type="button" className="secondary" onClick={() => {
          setGrantsError("");
          setLoadAttempt((attempt) => attempt + 1);
        }}>Try again</button>
      </div>}
      {agents.length > 0 ? <ul className="agent-list" aria-labelledby={headingId}>
        {agents.map((agent) => {
          const labels = agent.channelIds.map((id) => {
            const { label, detail } = existingOption(id);
            return detail === "Archived" ? `${label} (archived)` : label;
          });
          if (agent.allPublicChannels) labels.unshift("All public channels");
          const connections = grants.filter(({ agentId }) => agentId === agent.id);
          const editing = editor?.kind === "channels" && editor.agent.id === agent.id ? editor : undefined;
          const access = editing && { ...editing.access,
            channelIds: editing.access.channelIds.filter((id) => activeOptions.has(id) || agent.channelIds.includes(id)),
          };
          const edited = access && (access.allPublicChannels !== Boolean(agent.allPublicChannels)
            || access.channelIds.length !== agent.channelIds.length || access.channelIds.some((id) => !agent.channelIds.includes(id)));
          return <li key={agent.id}>
            <div className="agent-list-row">
              <div>
                <strong>{agent.name}</strong>
                {agent.revokedAt && <p>Bearer token revoked</p>}
                <p>{labels.length ? labels.join(", ") : "No channel access"}</p>
              </div>
              <div className="agent-row-actions">
                <button type="button" className="secondary" disabled={actionsDisabled} data-agent-edit
                  aria-label={`Edit channels for ${agent.name}`}
                  onClick={(event) => openEditor({ kind: "channels", agent,
                    access: { channelIds: agent.channelIds, allPublicChannels: Boolean(agent.allPublicChannels) },
                  }, event.currentTarget)}>Edit channels</button>
                <button type="button" className="secondary" disabled={actionsDisabled} data-agent-token
                  aria-label={agent.revokedAt ? `Issue new token for ${agent.name}` : `Rotate token for ${agent.name}`}
                  onClick={(event) => void changeConnection({ kind: "rotate", agent }, event.currentTarget)}>
                  {agent.revokedAt ? "Issue new token" : "Rotate token"}
                </button>
                {!agent.revokedAt && <button type="button" className="secondary agent-revoke" disabled={actionsDisabled}
                  aria-label={`Revoke token for ${agent.name}`}
                  onClick={(event) => openEditor({ kind: "revoke", agent }, event.currentTarget)}>Revoke token</button>}
              </div>
            </div>
            {connections.length > 0 && <ul className="agent-oauth-list" aria-label={`OAuth connections for ${agent.name}`}>
              {connections.map((grant) => <li key={grant.id}>
                <div className="agent-oauth-list-row">
                  <div>
                    <strong>{grant.clientName}</strong>
                    <p>{grant.scopes.map((scope) => agentOAuthPermissionLabels[scope]).join(", ")}</p>
                    <p>Connected <time dateTime={grant.createdAt}>{dateTime.format(new Date(grant.createdAt))}</time></p>
                  </div>
                  <button type="button" className="secondary agent-revoke" disabled={actionsDisabled}
                    aria-label={`Disconnect ${grant.clientName} from ${agent.name}`}
                    onClick={(event) => openEditor({ kind: "revokeOAuth", grant }, event.currentTarget)}>Disconnect</button>
                </div>
                {editor?.kind === "revokeOAuth" && editor.grant.id === grant.id && <div className="agent-confirmation" role="group"
                  aria-label={`Confirm disconnecting ${grant.clientName}`}>
                  <p>Disconnect {grant.clientName} to withdraw its OAuth permissions for {agent.name}.</p>
                  {error && <p className="form-error" role="alert">{error}</p>}
                  <div className="agent-row-actions">
                    <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={closeEditor}>Cancel</button>
                    <button type="button" className="primary" disabled={pending} onClick={() => void changeConnection({ kind: "revokeOAuth", grant })}>
                      {pending ? "Disconnecting…" : "Disconnect app"}
                    </button>
                  </div>
                </div>}
              </li>)}
            </ul>}
            {editing && access && <form className="agent-editor" aria-label={`Edit channels for ${agent.name}`} onSubmit={(event) => {
              event.preventDefault();
              if (edited) void changeConnection({ kind: "channels", agent, access });
            }}>
              <AgentChannelAccessPicker options={[...channelOptions, ...agent.channelIds.filter((id) => !activeOptions.has(id)).map(existingOption)]}
                value={access} onChange={(access) => setEditor({ ...editing, access })} pending={pending} focusSearch />
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="agent-row-actions">
                <button type="button" className="secondary" disabled={pending} onClick={closeEditor}>Cancel</button>
                <button type="submit" className="primary" disabled={pending || !edited}>{pending ? "Saving…" : "Save channels"}</button>
              </div>
            </form>}
            {editor?.kind === "revoke" && editor.agent.id === agent.id && <div className="agent-confirmation" role="group"
              aria-label={`Confirm revoking ${agent.name}’s token`}>
              <p>Revoke the bearer token to stop apps using it from accessing {agent.name}. Its past posts stay in their channels.</p>
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="agent-row-actions">
                <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={closeEditor}>Cancel</button>
                <button type="button" className="primary" disabled={pending} onClick={() => void changeConnection({ kind: "revoke", agent })}>
                  {pending ? "Revoking…" : "Revoke token"}
                </button>
              </div>
            </div>}
          </li>;
        })}
      </ul> : !editor && <p className="agent-empty">You have no agents yet.</p>}
      {agents.some((agent) => !agent.revokedAt) && <p className="agent-empty">Rotating a token disables the current token.</p>}
    </> : <p role="status">Loading your agents…</p>}
  </div>;
}
