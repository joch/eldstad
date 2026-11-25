import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatChannel, ManagedAgentConnection, ManagedAgentCredentials } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

type Editor =
  | { kind: "create"; channelIds: string[] }
  | { kind: "channels"; agent: ManagedAgentConnection; channelIds: string[] }
  | { kind: "revoke"; agent: ManagedAgentConnection };

type Change =
  | { kind: "create"; name: string; channelIds: string[] }
  | { kind: "channels"; agent: ManagedAgentConnection; channelIds: string[] }
  | { kind: "rotate" | "revoke"; agent: ManagedAgentConnection };

type ChannelOption = { id: string; label: string; detail?: string };

function AgentChannelPicker({ options, value, onChange, pending, focusSearch = false }: {
  options: ChannelOption[];
  value: string[];
  onChange: (channelIds: string[]) => void;
  pending: boolean;
  focusSearch?: boolean;
}) {
  const id = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase().replace(/^#/, "");
  const matches = options.filter(({ label }) => label.toLowerCase().includes(search));

  useEffect(() => {
    if (focusSearch) searchField.current?.focus();
  }, [focusSearch]);

  return <fieldset className="agent-channel-picker" disabled={pending}>
    <legend>Channel access</legend>
    <div className="agent-channel-search">
      <label htmlFor={id} className="sr-only">Search channels</label>
      <input id={id} ref={searchField} autoComplete="off" type="search" placeholder="Search channels"
        value={query} onChange={(event) => setQuery(event.currentTarget.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") event.preventDefault();
          if (event.key === "Escape" && query) {
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }
        }} />
    </div>
    {matches.length ? <div className="agent-channel-options">
      {matches.map(({ id, label, detail }) => <label key={id} className="agent-channel-option">
        <input type="checkbox" checked={value.includes(id)} onChange={(event) => {
          onChange(event.currentTarget.checked ? [...value, id] : value.filter((selected) => selected !== id));
        }} />
        <span>{label}</span>
        {detail && <small>{detail}</small>}
      </label>)}
    </div> : <p className="input-hint" role="status">{search ? "No channels match your search." : "No channels available."}</p>}
    <p className="input-hint" role="status">{value.length} {value.length === 1 ? "channel" : "channels"} selected</p>
  </fieldset>;
}

export function AgentsPreference({ channels, archivedChannels, onPendingChange, onSessionExpired }: {
  channels: ChatChannel[];
  archivedChannels: ChatChannel[];
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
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
  const [loadError, setLoadError] = useState("");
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

  function existingOption(id: string): ChannelOption {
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
    api.agents(controller.signal).then(({ agents: list }) => {
      if (!controller.signal.aborted) setAgents(list);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load your agents. Try again."));
    });
    return () => controller.abort();
  }, [loadAttempt, onSessionExpired]);

  const editorKind = editor?.kind;
  useEffect(() => {
    if (editorKind === "create") nameField.current?.focus();
    if (editorKind === "revoke") cancelButton.current?.focus();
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
        const { agent } = await api.updateAgentChannels(change.agent.id, change.channelIds, signal);
        if (signal.aborted) return;
        replaceAgent(agent);
        closeEditor();
        setAnnouncement(`Channel access updated for ${agent.name}.`);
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
        ? await api.createAgent(change.name, change.channelIds, signal)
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

  function create(event: FormEvent<HTMLFormElement>, channelIds: string[]) {
    event.preventDefault();
    if (name.trim() && channelIds.length) void changeConnection({ kind: "create", name: name.trim(), channelIds });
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

  const createChannelIds = editor?.kind === "create" ? editor.channelIds.filter((id) => activeOptions.has(id)) : [];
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
        <button type="button" className="primary" disabled={actionsDisabled || !channels.length}
          onClick={(event) => openEditor({ kind: "create", channelIds: [] }, event.currentTarget)}>Add agent</button>
      </div>
      {editor?.kind === "create" && <form className="agent-form agent-editor" aria-label="Add an agent" onSubmit={(event) => create(event, createChannelIds)}>
        <label htmlFor={nameId}>Agent name</label>
        <input className="agent-name-field" id={nameId} ref={nameField} value={name} type="text"
          placeholder="My Codex" autoComplete="off" maxLength={80} required readOnly={pending}
          onChange={(event) => setName(event.currentTarget.value)} />
        <AgentChannelPicker options={channelOptions} value={createChannelIds}
          onChange={(channelIds) => setEditor({ ...editor, channelIds })} pending={pending} />
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="agent-row-actions">
          <button type="button" className="secondary" disabled={pending} onClick={closeEditor}>Cancel</button>
          <button type="submit" className="primary" disabled={pending || !name.trim() || !createChannelIds.length}>
            {pending ? "Creating…" : "Create agent"}
          </button>
        </div>
      </form>}
      {!editor && error && <p className="form-error" role="alert">{error}</p>}
      {!channels.length && <p className="input-hint">Join a channel to connect an agent.</p>}
      <p className="sr-only" role="status">{announcement}</p>
      {credentials && <section className="agent-credentials" aria-labelledby={credentialsId}>
        <h4 id={credentialsId} ref={credentialsHeading} tabIndex={-1}>Credentials for {credentials.agent.name}</h4>
        <p>Add the MCP URL and bearer token to your agent app. Copy the token now. Eldstad displays it only when issued.</p>
        {[
          { id: `${credentialsId}-mcp-url`, label: "MCP URL", copyLabel: "URL", value: credentials.mcpUrl },
          { id: `${credentialsId}-bearer-token`, label: "Bearer token", copyLabel: "token", value: credentials.token },
        ].map(({ id, label, copyLabel, value }) => <div className="agent-credential" key={id}>
          <label htmlFor={id}>{label}</label>
          <div className="agent-input-row">
            <input id={id} value={value} type="text" readOnly autoComplete="off" spellCheck={false} />
            <button type="button" className="secondary" disabled={pending} onClick={() => void copy(value, label, id)}>Copy {copyLabel}</button>
          </div>
        </div>)}
        {copyStatus && <p role="status">{copyStatus}</p>}
      </section>}
      {agents.length > 0 ? <ul className="agent-list" aria-labelledby={headingId}>
        {agents.map((agent) => {
          const labels = agent.channelIds.map((id) => {
            const { label, detail } = existingOption(id);
            return detail === "Archived" ? `${label} (archived)` : label;
          });
          const editing = editor?.kind === "channels" && editor.agent.id === agent.id ? editor : undefined;
          const selected = editing?.channelIds.filter((id) => activeOptions.has(id) || agent.channelIds.includes(id)) ?? [];
          const edited = selected.length !== agent.channelIds.length || selected.some((id) => !agent.channelIds.includes(id));
          return <li key={agent.id}>
            <div className="agent-list-row">
              <div>
                <strong>{agent.name}</strong>
                {agent.revokedAt && <p>Token revoked</p>}
                <p>{labels.length ? labels.join(", ") : "No channel access"}</p>
              </div>
              <div className="agent-row-actions">
                <button type="button" className="secondary" disabled={actionsDisabled}
                  aria-label={`Edit channels for ${agent.name}`}
                  onClick={(event) => openEditor({ kind: "channels", agent, channelIds: agent.channelIds }, event.currentTarget)}>Edit channels</button>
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
            {editing && <form className="agent-editor" aria-label={`Edit channels for ${agent.name}`} onSubmit={(event) => {
              event.preventDefault();
              if (edited) void changeConnection({ kind: "channels", agent, channelIds: selected });
            }}>
              <AgentChannelPicker options={[...channelOptions, ...agent.channelIds.filter((id) => !activeOptions.has(id)).map(existingOption)]}
                value={selected} onChange={(channelIds) => setEditor({ ...editing, channelIds })} pending={pending} focusSearch />
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="agent-row-actions">
                <button type="button" className="secondary" disabled={pending} onClick={closeEditor}>Cancel</button>
                <button type="submit" className="primary" disabled={pending || !edited}>{pending ? "Saving…" : "Save channels"}</button>
              </div>
            </form>}
            {editor?.kind === "revoke" && editor.agent.id === agent.id && <div className="agent-confirmation" role="group"
              aria-label={`Confirm revoking ${agent.name}’s token`}>
              <p>Revoke {agent.name}’s token to stop its access to all channels. Its past posts stay in their channels.</p>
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
