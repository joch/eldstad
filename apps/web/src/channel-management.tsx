import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChannelMemberChoice, ChannelVisibility, ChatChannel } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

type DialogCallbacks = { onClose: () => void; onSessionExpired: () => void };

export type ChannelSettingsPage = "members" | "webhooks" | "sharing";

export function ChannelSettings({ channel, onClose, onSaved, onManage, returnFrom, onSessionExpired }: DialogCallbacks & {
  channel: ChatChannel; onSaved: () => void; onManage: (page: ChannelSettingsPage) => void;
  returnFrom?: ChannelSettingsPage;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController>(null);
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const initialFocus = useRef(returnFrom);

  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    lifetime.current = controller;
    element?.showModal();
    if (initialFocus.current) element?.querySelector<HTMLButtonElement>(`[data-channel-settings-page="${initialFocus.current}"]`)?.focus();
    return () => {
      controller.abort();
      element?.close();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const description = String(fields.get("description") ?? "").trim();
    sending.current = true;
    setPending(true);
    setError("");
    try {
      await api.updateChannel(channel.id, { name, description }, signal);
      if (!signal.aborted) onSaved();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save channel settings. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <dialog className="members-dialog" ref={dialog} aria-labelledby="channel-settings-title"
      onCancel={(event) => { event.preventDefault(); if (!sending.current) onClose(); }}
      onKeyDown={(event) => event.stopPropagation()}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <div><h2 id="channel-settings-title">Channel settings</h2><p>#{channel.name}</p></div>
          <button type="button" className="icon-button" aria-label="Close channel settings" disabled={pending} onClick={onClose}>×</button>
        </header>
        <form className="channel-form" onSubmit={(event) => void submit(event)}>
          <label htmlFor="channel-settings-name">Channel name</label>
          <input autoFocus id="channel-settings-name" name="name" defaultValue={channel.name} maxLength={60} readOnly={pending}
            autoComplete="off" spellCheck={false} pattern="[a-z0-9]+(?:-+[a-z0-9]+)*" aria-describedby="channel-settings-name-hint" required />
          <p className="input-hint" id="channel-settings-name-hint">Use lowercase letters, numbers, or hyphens between words.</p>
          <label htmlFor="channel-settings-description">Description</label>
          <textarea id="channel-settings-description" name="description" defaultValue={channel.description} rows={2} maxLength={240}
            readOnly={pending} />
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="submit" className="primary" disabled={pending}>{pending ? "Saving…" : "Save changes"}</button>
        </form>
        <div className="channel-settings-actions">
          {channel.canManageMembers && <button type="button" className="secondary" data-channel-settings-page="members"
            aria-haspopup="dialog" disabled={pending} onClick={() => onManage("members")}>Channel members</button>}
          {channel.canManageWebhooks && <button type="button" className="secondary" data-channel-settings-page="webhooks"
            aria-haspopup="dialog" disabled={pending} onClick={() => onManage("webhooks")}>Webhooks</button>}
          {channel.canShare && <button type="button" className="secondary" data-channel-settings-page="sharing"
            aria-haspopup="dialog" disabled={pending} onClick={() => onManage("sharing")}>Share with another workspace</button>}
        </div>
      </div>
    </dialog>
  );
}

export function CreateChannel({ onClose, onCreated, onSessionExpired }: DialogCallbacks & {
  onCreated: (channel: ChatChannel) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController>(null);
  const sending = useRef(false);
  const [visibility, setVisibility] = useState<ChannelVisibility>("workspace");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    lifetime.current = controller;
    element?.showModal();
    return () => {
      controller.abort();
      element?.close();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    const fields = new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    setError("");
    try {
      const { channel } = await api.createChannel({
        name: String(fields.get("name") ?? "").trim(),
        description: String(fields.get("description") ?? "").trim(),
        visibility,
      }, signal);
      if (!signal.aborted) onCreated(channel);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not create this channel. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <dialog className="members-dialog" ref={dialog} aria-labelledby="create-channel-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => event.stopPropagation()}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <h2 id="create-channel-title">Create channel</h2>
          <button type="button" className="icon-button" aria-label="Close create channel" onClick={onClose}>×</button>
        </header>
        <form className="channel-form" onSubmit={(event) => void submit(event)}>
          <label htmlFor="new-channel-name">Channel name</label>
          <input autoFocus id="new-channel-name" name="name" placeholder="project-notes" maxLength={60}
            autoComplete="off" spellCheck={false} pattern="[a-z0-9]+(?:-+[a-z0-9]+)*" aria-describedby="channel-name-hint" required />
          <p className="input-hint" id="channel-name-hint">Use lowercase letters, numbers, or hyphens between words.</p>
          <label htmlFor="new-channel-description">Description</label>
          <textarea id="new-channel-description" name="description" rows={2} maxLength={240} />
          <label htmlFor="new-channel-visibility">Visibility</label>
          <select id="new-channel-visibility" value={visibility} aria-describedby="channel-visibility-hint"
            onChange={(event) => setVisibility(event.currentTarget.value === "private" ? "private" : "workspace")}>
            <option value="workspace">Workspace</option>
            <option value="private">Private</option>
          </select>
          <p className="input-hint" id="channel-visibility-hint">{visibility === "private"
            ? "Starts with just you. You can add people in channel settings."
            : "Everyone in the workspace can read and post."}</p>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="submit" className="primary" disabled={pending}>{pending ? "Creating channel…" : "Create channel"}</button>
        </form>
      </div>
    </dialog>
  );
}

export function ManageChannelMembers({ channel, onClose, onSessionExpired }: DialogCallbacks & { channel: ChatChannel }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const sending = useRef(false);
  const [members, setMembers] = useState<ChannelMemberChoice[]>();
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [removeTarget, setRemoveTarget] = useState<ChannelMemberChoice>();

  async function load(signal: AbortSignal) {
    setLoadError("");
    try {
      const { members } = await api.channelMembers(channel.id, signal);
      if (!signal.aborted) setMembers(members);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load channel members. Try again."));
    }
  }

  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    lifetime.current = controller;
    element?.showModal();
    void load(controller.signal);
    return () => {
      controller.abort();
      element?.close();
    };
  }, [channel.id, onSessionExpired]);

  useEffect(() => {
    if (removeTarget) cancelButton.current?.focus();
  }, [removeTarget]);

  function cancelRemoval() {
    setRemoveTarget(undefined);
    setError("");
    requestAnimationFrame(() => removeButton.current?.focus());
  }

  async function update(member: ChannelMemberChoice, allowed: boolean) {
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    sending.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      await api.setChannelMember(channel.id, member.id, allowed, signal);
      if (signal.aborted) return;
      setMembers((previous = []) => previous.map((entry) => entry.id === member.id
        ? { ...entry, role: allowed ? "member" : null } : entry));
      setNotice(allowed ? `${member.name} now has access.` : `${member.name} no longer has access.`);
      setRemoveTarget(undefined);
      requestAnimationFrame(() => document.getElementById(`channel-member-action-${member.id}`)?.focus());
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update channel access. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <dialog className="members-dialog" ref={dialog} aria-labelledby="channel-members-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!removeTarget) onClose();
        else if (!pending) cancelRemoval();
      }} onKeyDown={(event) => event.stopPropagation()}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <div><h2 id="channel-members-title">Channel members</h2><p>#{channel.name} · Private channel</p></div>
          <button type="button" className="icon-button" aria-label="Close channel members" onClick={onClose}>×</button>
        </header>
        {notice && <p className="members-notice" role="status">{notice}</p>}
        {!removeTarget && error && <p className="form-error" role="alert">{error}</p>}
        {loadError ? <div className="members-list-error">
          <p className="form-error" role="alert">{loadError}</p>
          <button type="button" className="secondary" onClick={() => {
            const signal = lifetime.current?.signal;
            if (signal) void load(signal);
          }}>Try again</button>
        </div> : members ? <ul className="members-list" aria-label="Workspace people">
          {members.map((member) => <li key={member.id}>
            <div className="members-row">
              <div><strong>{member.name}</strong><p>{member.role === "owner" ? "Channel owner" : member.role ? "Has access" : "No access"}</p></div>
              {member.role !== "owner" && <button type="button" className="secondary" id={`channel-member-action-${member.id}`}
                aria-label={`${member.role ? "Remove" : "Add"} ${member.name}`} disabled={pending || Boolean(removeTarget)}
                onClick={(event) => {
                  if (!member.role) void update(member, true);
                  else {
                    removeButton.current = event.currentTarget;
                    setRemoveTarget(member);
                    setError("");
                  }
                }}>{member.role ? "Remove" : "Add"}</button>}
            </div>
            {removeTarget?.id === member.id && <div className="member-confirmation" role="group" aria-label={`Confirm removing ${member.name}`}>
              <p>Remove {member.name}’s access to #{channel.name}, including their agents.</p>
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="members-row-actions">
                <button type="button" ref={cancelButton} className="secondary" disabled={pending} onClick={cancelRemoval}>Cancel</button>
                <button type="button" className="primary" disabled={pending} onClick={() => void update(member, false)}>Remove access</button>
              </div>
            </div>}
          </li>)}
        </ul> : <p role="status">Loading channel members…</p>}
      </div>
    </dialog>
  );
}
