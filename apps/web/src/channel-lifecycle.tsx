import { useEffect, useId, useRef, useState } from "react";
import type { ChatChannel } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

type Change = "archived" | "restored" | "deleted";
type Confirmation = "archived" | "deleted";

export function ChannelLifecyclePanel({ channel, isDefault, onChanged, onPendingChange, onSessionExpired }: {
  channel: ChatChannel;
  isDefault: boolean;
  onChanged: (action: Change) => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const lifetime = useRef<AbortController>(null);
  const sending = useRef(false);
  const confirmationName = useRef<HTMLInputElement>(null);
  const confirmArchive = useRef<HTMLButtonElement>(null);
  const archiveButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const archived = Boolean(channel.archivedAt);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (confirmation === "archived") confirmArchive.current?.focus();
    if (confirmation === "deleted") confirmationName.current?.focus();
  }, [confirmation]);

  function resetConfirmation() {
    setConfirmation(undefined);
    setName("");
    setError("");
  }

  function cancel() {
    const button = confirmation === "deleted" ? deleteButton : archiveButton;
    resetConfirmation();
    requestAnimationFrame(() => button.current?.focus());
  }

  async function update(change: Change) {
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    sending.current = true;
    setPending(true);
    setError("");
    onPendingChange(true);
    try {
      if (change === "deleted") await api.deleteChannel(channel.id, name, signal);
      else await api.setChannelArchived(channel.id, change === "archived", signal);
      if (signal.aborted) return;
      resetConfirmation();
      onChanged(change);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update this channel. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  if (isDefault) return <p className="members-notice">Choose a different default channel in Workspace settings before archiving or deleting this one.</p>;

  return <div className="settings-panel-stack" onKeyDown={(event) => {
    if (event.key !== "Escape" || !confirmation || pending) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }}>
    <div className="members-group">
      <h3>{archived ? "Restore channel" : "Archive channel"}</h3>
      <p className="members-notice">{archived
        ? "Restore this channel to resume posting."
        : "Make the channel read-only and keep its history available to members. Sharing links expire."}</p>
      <div className="members-row-actions">
        <button type="button" className="secondary" ref={archiveButton} disabled={pending || Boolean(confirmation)}
          onClick={() => {
            setError("");
            if (archived) void update("restored");
            else setConfirmation("archived");
          }}>{archived ? "Restore channel" : "Archive channel"}</button>
      </div>
      {confirmation === "archived" && <div className="member-confirmation">
        <p>Archive <strong>#{channel.name}</strong>?</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="members-row-actions">
          <button type="button" className="secondary" ref={confirmArchive} disabled={pending} onClick={cancel}>Cancel</button>
          <button type="button" className="primary" disabled={pending}
            onClick={() => void update("archived")}>{pending ? "Archiving…" : "Confirm archive"}</button>
        </div>
      </div>}
    </div>
    <div className="members-group">
      <h3>Delete channel</h3>
      <p className="members-notice">Permanently delete the channel, its messages, and its files.</p>
      <div className="members-row-actions">
        <button type="button" className="secondary member-revoke" ref={deleteButton} disabled={pending || Boolean(confirmation)}
          onClick={() => { setError(""); setConfirmation("deleted"); }}>Delete channel</button>
      </div>
      {confirmation === "deleted" && <form className="member-confirmation channel-form" onSubmit={(event) => {
        event.preventDefault();
        if (name === channel.name) void update("deleted");
      }}>
        <label htmlFor={id}>Type {channel.name} to confirm</label>
        <input id={id} ref={confirmationName} value={name} readOnly={pending} autoComplete="off" spellCheck={false}
          onChange={(event) => setName(event.currentTarget.value)} />
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="members-row-actions">
          <button type="button" className="secondary" disabled={pending} onClick={cancel}>Cancel</button>
          <button type="submit" className="primary" disabled={name !== channel.name || pending}>
            {pending ? "Deleting…" : "Delete permanently"}
          </button>
        </div>
      </form>}
    </div>
    {!confirmation && error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}
