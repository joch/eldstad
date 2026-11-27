import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, messageForError } from "./api";
import { ChatIcon } from "./chat-icons";
import { AgentConnectorFields, connectorDrafts, connectorDraftState, maxConnectorTools, type ConnectorDraft,
  type SavedConnector } from "./mcp-connector-editor";

export function PersonalAgentConnectors({ onClose, onSaved, onSessionExpired }: {
  onClose: () => void;
  onSaved: () => void;
  onSessionExpired: () => void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const save = useRef<AbortController>(null);
  const [attempt, setAttempt] = useState(0);
  const [saved, setSaved] = useState<SavedConnector[]>();
  const [drafts, setDrafts] = useState<ConnectorDraft[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const expire = useEffectEvent(() => onSessionExpired());

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      save.current?.abort();
      element?.close();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void api.personalAgentConnectors(controller.signal).then(({ connectors }) => {
      if (controller.signal.aborted) return;
      setSaved(connectors);
      setDrafts(connectorDrafts(connectors));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) expire();
      else setError(messageForError(cause, "Could not load your MCP connections."));
    });
    return () => controller.abort();
  }, [attempt]);

  const draftState = connectorDraftState(drafts, saved ?? []);
  const canSave = saved && draftState.valid && !draftState.unchanged && !pending;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || save.current) return;
    const controller = new AbortController();
    save.current = controller;
    setPending(true);
    setError("");
    try {
      await api.savePersonalAgentConnectors(draftState.input, controller.signal);
      if (!controller.signal.aborted) onSaved();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save your MCP connections."));
    } finally {
      if (save.current === controller) save.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <dialog className="members-dialog personal-agent-connectors" aria-labelledby={title} ref={dialog}
    onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="members-dialog-content">
      <header className="members-dialog-header">
        <div>
          <h2 id={title}>MCP connections</h2>
          <p>Connect tools your agent can use when you ask a question here.</p>
        </div>
        <button type="button" className="icon-button" aria-label="Close MCP connections" autoFocus disabled={pending} onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      {error && <p className="form-error" role="alert">{error}</p>}
      {!saved && (error
        ? <button type="button" className="secondary personal-agent-connectors-retry" onClick={() => {
          setError("");
          setAttempt((count) => count + 1);
        }}>Try again</button>
        : <p role="status" className="input-hint">Loading your connections…</p>)}
      {saved && <form className="channel-form built-in-agent-form" onSubmit={submit}>
        <fieldset disabled={pending}>
          <legend className="sr-only">MCP servers</legend>
          {drafts.length > 0 && <p className="input-hint">Choose up to {maxConnectorTools} read-only tools per server.</p>}
          <AgentConnectorFields scope={{ kind: "personal" }} available connectors={drafts} draftState={draftState}
            onSessionExpired={onSessionExpired} onChange={(update) => { setDrafts(update); setError(""); }} />
        </fieldset>
        <footer className="personal-agent-connectors-footer">
          <button type="button" className="secondary" disabled={pending} onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={!canSave}>{pending ? "Saving…" : "Save connections"}</button>
        </footer>
      </form>}
    </div>
  </dialog>;
}
