import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AgentConnection, AgentCredentials } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { OptionPicker } from "./search-channel-picker";

type Change = { kind: "create"; name: string } | { kind: "rotate" | "revoke"; agent: AgentConnection };

export function AgentsPreference({ channels, preferredChannelId, pending, onPendingChange, onSessionExpired }: {
  channels: { id: string; name: string }[];
  preferredChannelId?: string;
  pending: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const [selection, setSelection] = useState(preferredChannelId);
  const channel = channels.find(({ id }) => id === selection) ?? channels[0];
  if (!channel) return <p className="input-hint">Join a channel to connect an agent.</p>;

  return <div className="settings-panel-stack">
    <OptionPicker label="Channel access" value={channel.id} onChange={setSelection} disabled={pending} stacked
      options={channels.map(({ id, name }) => ({ id, label: `#${name}` }))} />
    <p className="input-hint">Connect an agent you already use. Each connection grants access to the channel selected here.</p>
    <ManageAgents key={channel.id} channel={channel} onPendingChange={onPendingChange} onSessionExpired={onSessionExpired} />
  </div>;
}

function ManageAgents({ channel, onPendingChange, onSessionExpired }: {
  channel: { id: string; name: string };
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const formArea = useRef<HTMLDivElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const mutationInFlight = useRef(false);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const [agents, setAgents] = useState<AgentConnection[]>();
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [credentials, setCredentials] = useState<AgentCredentials>();
  const [announcement, setAnnouncement] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [revokeTarget, setRevokeTarget] = useState<AgentConnection>();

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
    api.agents(channel.id, controller.signal).then(({ agents: list }) => {
      if (!controller.signal.aborted) setAgents(list);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load your agents. Try again."));
    });
    return () => controller.abort();
  }, [channel.id, loadAttempt, onSessionExpired]);

  useEffect(() => {
    if (revokeTarget) cancelButton.current?.focus();
  }, [revokeTarget]);

  async function changeConnection(change: Change) {
    const signal = lifetime.current?.signal;
    if (!signal || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setPending(true);
    onPendingChange(true);
    setError("");
    setCopyStatus("");
    setAnnouncement("");
    try {
      if (change.kind === "revoke") {
        await api.revokeAgent(channel.id, change.agent.id, signal);
        if (signal.aborted) return;
        const revokedAt = new Date().toISOString();
        setAgents((list = []) => list.map((agent) => agent.id === change.agent.id ? { ...agent, revokedAt } : agent));
        setCredentials((issued) => issued?.agent.id === change.agent.id ? undefined : issued);
        setRevokeTarget(undefined);
        setAnnouncement(`Access revoked for ${change.agent.name}.`);
        requestAnimationFrame(() => nameField.current?.focus());
        return;
      }

      const issued = change.kind === "create"
        ? await api.createAgent(channel.id, change.name, signal)
        : await api.rotateAgent(channel.id, change.agent.id, signal);
      if (signal.aborted) return;
      setAgents((list = []) => change.kind === "create"
        ? [...list, issued.agent]
        : list.map((agent) => agent.id === issued.agent.id ? issued.agent : agent));
      setCredentials(issued);
      setAnnouncement(`Credentials ready for ${issued.agent.name}.`);
      if (change.kind === "create") setName("");
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update this connection. Try again."));
    } finally {
      mutationInFlight.current = false;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (name.trim() && !revokeTarget) void changeConnection({ kind: "create", name: name.trim() });
  }

  function cancelRevoke() {
    setRevokeTarget(undefined);
    setError("");
    requestAnimationFrame(() => revokeButton.current?.focus());
  }

  async function copy(value: string, label: string, fieldId: string) {
    const signal = lifetime.current?.signal;
    try {
      await navigator.clipboard.writeText(value);
      if (!signal?.aborted) setCopyStatus(`Copied ${label}.`);
    } catch {
      if (signal?.aborted) return;
      const field = formArea.current?.querySelector<HTMLInputElement>(`#${fieldId}`);
      field?.focus();
      field?.select();
      setCopyStatus(`Copy the selected ${label} manually.`);
    }
  }

  return (
    <div className="settings-panel-stack" ref={formArea} onKeyDown={(event) => {
      if (event.key !== "Escape" || !revokeTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (!pending) cancelRevoke();
    }}>
        {loadError ? (
          <div className="agent-list-error">
            <p role="alert" className="form-error">{loadError}</p>
            <button type="button" className="secondary" onClick={() => {
              setLoadError("");
              setLoadAttempt((attempt) => attempt + 1);
            }}>Try again</button>
          </div>
        ) : agents ? (
          <>
            <form className="agent-form" onSubmit={create}>
              <label htmlFor="agent-name">Agent name</label>
              <div className="agent-input-row">
                <input id="agent-name" ref={nameField} value={name} type="text" placeholder="My Codex" autoComplete="off" maxLength={80} required
                  onChange={(event) => setName(event.currentTarget.value)} />
                <button className="primary" disabled={pending || Boolean(revokeTarget) || !name.trim()}>Add agent</button>
              </div>
            </form>
            {!revokeTarget && error && <p className="form-error" role="alert">{error}</p>}
            <p className="sr-only" role="status">{announcement}</p>
            {credentials && <section className="agent-credentials" aria-label="Agent connection credentials">
              <strong>{credentials.agent.name}</strong>
              <p>Add the MCP URL and bearer token to your agent app. Eldstad displays the token when it is issued.</p>
              {[
                { id: "agent-mcp-url", label: "MCP URL", copyLabel: "URL", value: credentials.mcpUrl },
                { id: "agent-bearer-token", label: "Bearer token", copyLabel: "token", value: credentials.token },
              ].map(({ id, label, copyLabel, value }) => <div className="agent-credential" key={id}>
                <label htmlFor={id}>{label}</label>
                <div className="agent-input-row">
                  <input id={id} value={value} type="text" readOnly autoComplete="off" spellCheck={false} />
                  <button type="button" className="secondary" disabled={pending} onClick={() => void copy(value, label, id)}>Copy {copyLabel}</button>
                </div>
              </div>)}
              {copyStatus && <p role="status">{copyStatus}</p>}
            </section>}
            {agents.length > 0 ? <ul className="agent-list" aria-label="Your channel agents">
              {agents.map((agent) => <li key={agent.id}>
                <div className="agent-list-row">
                  <div><strong>{agent.name}</strong>{agent.revokedAt && <p>Access revoked</p>}</div>
                  <div className="agent-row-actions">
                    <button type="button" className="secondary" disabled={pending || Boolean(revokeTarget)}
                      aria-label={agent.revokedAt ? `Issue new token for ${agent.name}` : `Rotate token for ${agent.name}`}
                      onClick={() => void changeConnection({ kind: "rotate", agent })}>{agent.revokedAt ? "Issue new token" : "Rotate token"}</button>
                    {!agent.revokedAt && <button type="button" className="secondary agent-revoke" aria-label={`Revoke access for ${agent.name}`}
                      disabled={pending || Boolean(revokeTarget)} onClick={(event) => {
                        revokeButton.current = event.currentTarget;
                        setRevokeTarget(agent);
                        setError("");
                      }}>Revoke access</button>}
                  </div>
                </div>
                {revokeTarget?.id === agent.id && <div className="agent-confirmation" role="group" aria-label={`Confirm revoking ${agent.name}`}>
                  <p>Revoke {agent.name}’s access to #{channel.name}. Its past posts stay in the channel.</p>
                  {error && <p className="form-error" role="alert">{error}</p>}
                  <div className="agent-row-actions">
                    <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={cancelRevoke}>Cancel</button>
                    <button type="button" className="primary" disabled={pending} onClick={() => void changeConnection({ kind: "revoke", agent })}>Revoke access</button>
                  </div>
                </div>}
              </li>)}
            </ul> : <p className="agent-empty">You have no agents in this channel yet.</p>}
            {agents.some((agent) => !agent.revokedAt) && <p className="agent-empty">Rotating a token disables the current token.</p>}
          </>
        ) : <p role="status">Loading your agents…</p>}
    </div>
  );
}
