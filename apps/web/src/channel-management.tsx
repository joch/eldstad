import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChannelMemberChoice, ChannelPostingPolicy, ChannelVisibility, ChatChannel, ChatPerson, WorkspaceChannelGroup, WorkspaceRole } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChannelLifecyclePanel } from "./channel-lifecycle";
import { ChannelOwnership } from "./channel-ownership";
import { ChannelSharing } from "./channel-sharing";
import { ManageGuestAccess } from "./guest-invites";
import { ManageWebhooks } from "./manage-webhooks";
import { OptionPicker } from "./search-channel-picker";
import { SettingsSectionView } from "./settings-dialog";
import type { SettingsSection } from "./settings-dialog";

type ChannelSettingsPage = "general" | "members" | "webhooks" | "sharing" | "ownership";
type ChannelPanelProps = { channel: ChatChannel; onSessionExpired: () => void; onPendingChange: (pending: boolean) => void };
const postingOptions = [
  { id: "everyone", label: "Everyone with access" },
  { id: "moderators", label: "Owners and admins" },
] as const satisfies readonly { id: ChannelPostingPolicy; label: string }[];

function AllChannelsButton({ pending, onBack }: { pending: boolean; onBack: () => void }) {
  return <button type="button" className="text-button settings-channel-back" disabled={pending} onClick={onBack}>
    <span aria-hidden="true">‹</span> All channels
  </button>;
}

export function ChannelSettings({ channel, workspaceRole, communityMode, canManageFederation, isDefault, onBack, onPendingChange, onSaved, onSharingChanged,
  onOpenFederation, onLifecycleChanged, onOwnershipTransferred, onSessionExpired }: {
  channel: ChatChannel;
  workspaceRole: WorkspaceRole;
  communityMode?: boolean;
  canManageFederation: boolean;
  isDefault: boolean;
  onBack: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
  onSaved: () => void;
  onSharingChanged: () => void;
  onOpenFederation: () => void;
  onLifecycleChanged: (action: "archived" | "restored" | "deleted") => void;
  onOwnershipTransferred: (channel: ChatChannel, newOwner: ChatPerson) => void;
}) {
  const lifetime = useRef<AbortController>(null);
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [postingPolicy, setPostingPolicy] = useState<ChannelPostingPolicy>();
  const heading = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState<ChannelSettingsPage>(() => {
    if (!channel.canManageSettings) return "sharing";
    return channel.archivedAt ? "ownership" : "general";
  });
  const [visited, setVisited] = useState<ReadonlySet<ChannelSettingsPage>>(() => new Set([page]));
  const selectedPostingPolicy = postingPolicy ?? channel.postingPolicy ?? "everyone";

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  useLayoutEffect(() => heading.current?.focus({ preventScroll: true }), []);
  useLayoutEffect(() => onPendingChange(pending), [onPendingChange, pending]);
  useLayoutEffect(() => () => onPendingChange(false), [onPendingChange]);
  useEffect(() => {
    if (postingPolicy === channel.postingPolicy) setPostingPolicy(undefined);
  }, [channel.postingPolicy, postingPolicy]);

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
    setSaved(false);
    try {
      await api.updateChannel(channel.id, { name, description, postingPolicy }, signal);
      if (!signal.aborted) {
        setSaved(true);
        onSaved();
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save channel settings. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  async function transferOwnership(member: ChatPerson) {
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    sending.current = true;
    setPending(true);
    try {
      const { channel: updatedChannel } = await api.transferChannelOwnership(channel.id, member.id, signal);
      if (!signal.aborted) onOwnershipTransferred(updatedChannel, member);
    } catch (cause) {
      if (!signal.aborted && cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else throw cause;
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  const general = <form className="channel-form" onSubmit={(event) => void submit(event)} onChange={() => setSaved(false)}>
    <label htmlFor="channel-settings-name">Channel name</label>
    <input id="channel-settings-name" name="name" defaultValue={channel.name} maxLength={60} readOnly={pending}
      autoComplete="off" spellCheck={false} pattern="[a-z0-9]+(?:-+[a-z0-9]+)*" aria-describedby="channel-settings-name-hint" required />
    <p className="input-hint" id="channel-settings-name-hint">Use lowercase letters, numbers, or hyphens between words.</p>
    <label htmlFor="channel-settings-description">Description</label>
    <textarea id="channel-settings-description" name="description" defaultValue={channel.description} rows={2} maxLength={240} readOnly={pending} />
    <OptionPicker label="Who can start new posts?" value={selectedPostingPolicy}
      options={postingOptions} descriptionId="channel-settings-posting-hint" disabled={pending} stacked onChange={(policy) => {
        setPostingPolicy(policy);
        setSaved(false);
      }} />
    <p className="input-hint" id="channel-settings-posting-hint">
      {selectedPostingPolicy === "moderators"
        ? "The channel owner, workspace owners and admins can start new posts. Everyone with access can still react and reply in threads."
        : "Everyone with access can react and reply in threads."}
    </p>
    {error && <p className="form-error" role="alert">{error}</p>}
    {saved && <p className="members-notice" role="status">Channel settings saved.</p>}
    <button type="submit" className="primary" disabled={pending}>{pending ? "Saving…" : "Save changes"}</button>
  </form>;

  const sections: SettingsSection<ChannelSettingsPage>[] = [];
  const panelProps = { channel, onSessionExpired, onPendingChange: setPending };
  if (channel.canManageSettings) {
    if (!channel.archivedAt) sections.push({ id: "general", label: "Details", icon: "settings", panel: general });
    if (channel.canManageMembers) sections.push({ id: "members", label: "Members", icon: "people",
      panel: visited.has("members") && <ManageChannelMembers {...panelProps} active={page === "members"} communityMode={communityMode} /> });
  }
  if (channel.canShare) {
    const active = page === "sharing" || !channel.canManageSettings;
    sections.push({ id: "sharing", label: "Sharing", icon: "link",
      panel: (active || visited.has("sharing")) && <ChannelSharing {...panelProps} active={active} workspaceRole={workspaceRole}
        canManageFederation={canManageFederation} onChanged={onSharingChanged} onOpenFederation={onOpenFederation} /> });
  }
  if (channel.canManageSettings) {
    if (channel.canManageWebhooks) sections.push({ id: "webhooks", label: "Webhooks", icon: "inbox",
      panel: visited.has("webhooks") && <ManageWebhooks {...panelProps} /> });
    sections.push({ id: "ownership", label: "Ownership & lifecycle", icon: "people",
      panel: <>
        {page === "ownership" && <div className="members-group">
          <h3>Transfer ownership</h3>
          <ChannelOwnership channel={channel} pending={pending} onTransfer={transferOwnership} onSessionExpired={onSessionExpired} />
        </div>}
        <div className={channel.archivedAt ? undefined : "channel-lifecycle"}>
          <ChannelLifecyclePanel channel={channel} isDefault={isDefault} onPendingChange={setPending}
            onChanged={onLifecycleChanged} onSessionExpired={onSessionExpired} />
        </div>
      </> });
  }

  const active = sections.find(({ id }) => id === page)?.id ?? sections[0]?.id;
  if (!active) return null;
  return <>
    <header className="settings-channel-header">
      <AllChannelsButton pending={pending} onBack={onBack} />
      <span className="settings-channel-scope">Channel settings</span>
      <h2 ref={heading} tabIndex={-1}>#{channel.name}</h2>
      <p>{channel.archivedAt ? "Archived" : channel.visibility === "private" ? "Private channel" : "Workspace channel"}
        {channel.sharedWith && ` · Shared with ${channel.sharedWith}`}</p>
    </header>
    <SettingsSectionView title={`#${channel.name} settings`} sections={sections} active={active}
      pending={pending} onSelect={(next) => {
        setPage(next);
        if (!visited.has(next)) setVisited(new Set([...visited, next]));
      }} />
  </>;
}

export function CreateChannel({ channelGroups, onBack, onCreated, onPendingChange, onSessionExpired }: {
  channelGroups: readonly WorkspaceChannelGroup[];
  onBack: () => void;
  onCreated: (channel: ChatChannel) => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const nameField = useRef<HTMLInputElement>(null);
  const lifetime = useRef<AbortController>(null);
  const sending = useRef(false);
  const [visibility, setVisibility] = useState<ChannelVisibility>("workspace");
  const [kind, setKind] = useState<NonNullable<ChatChannel["kind"]>>("chat");
  const [groupId, setGroupId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const groups = channelGroups.filter(({ canManage }) => canManage);
  const selectedGroupId = groups.find(({ id }) => id === groupId)?.id ?? "";

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const focus = requestAnimationFrame(() => nameField.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(focus);
      controller.abort();
    };
  }, []);
  useLayoutEffect(() => () => onPendingChange(false), [onPendingChange]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    const fields = new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    onPendingChange(true);
    setError("");
    try {
      const { channel } = await api.createChannel({
        name: String(fields.get("name") ?? "").trim(),
        description: String(fields.get("description") ?? "").trim(),
        kind,
        visibility,
        groupId: selectedGroupId || undefined,
      }, signal);
      if (!signal.aborted) onCreated(channel);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not create this channel. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  return <>
    <header className="settings-channel-header">
      <AllChannelsButton pending={pending} onBack={onBack} />
      <h2 id="create-channel-title">New channel</h2>
    </header>
    <form className="channel-form settings-channel-create" aria-labelledby="create-channel-title" onSubmit={(event) => void submit(event)}>
      <label htmlFor="new-channel-name">Channel name</label>
      <input ref={nameField} id="new-channel-name" name="name" placeholder="project-notes" maxLength={60} readOnly={pending}
        autoComplete="off" spellCheck={false} pattern="[a-z0-9]+(?:-+[a-z0-9]+)*" aria-describedby="channel-name-hint" required />
      <p className="input-hint" id="channel-name-hint">Use lowercase letters, numbers, or hyphens between words.</p>
      <label htmlFor="new-channel-description">Description</label>
      <textarea id="new-channel-description" name="description" rows={2} maxLength={240} readOnly={pending} />
      <OptionPicker label="Channel type" value={kind} onChange={setKind} disabled={pending}
        options={[{ id: "chat", label: "Chat" }, { id: "forum", label: "Forum" }]}
        descriptionId="channel-type-hint" stacked />
      <p className="input-hint" id="channel-type-hint">{kind === "forum"
        ? "Browse titled posts and reply in their threads." : "Send messages in a conversation timeline."}</p>
      <OptionPicker label="Visibility" value={visibility} onChange={setVisibility} disabled={pending}
        options={[{ id: "workspace", label: "Workspace" }, { id: "private", label: "Private" }]}
        descriptionId="channel-visibility-hint" stacked />
      <p className="input-hint" id="channel-visibility-hint">{visibility === "private"
        ? "Starts with just you. You can add people in channel settings."
        : "Everyone in the workspace can read and post."}</p>
      {groups.length > 0 && <OptionPicker label="Channel group" value={selectedGroupId} onChange={setGroupId} disabled={pending}
        options={[{ id: "", label: "Ungrouped" }, ...groups.map(({ id, name }) => ({ id, label: name }))]} stacked />}
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={pending}>{pending ? "Creating channel…" : "Create channel"}</button>
    </form>
  </>;
}

function ManageChannelMembers({ channel, onSessionExpired, onPendingChange, active, communityMode }: ChannelPanelProps & {
  active: boolean; communityMode?: boolean;
}) {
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
  const [guestPending, setGuestPending] = useState(false);
  const guestPendingChange = useCallback((sending: boolean) => {
    setGuestPending(sending);
    onPendingChange(sending);
  }, [onPendingChange]);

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
    const controller = new AbortController();
    lifetime.current = controller;
    void load(controller.signal);
    return () => controller.abort();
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
    if (!signal || sending.current || guestPending) return;
    sending.current = true;
    setPending(true);
    onPendingChange(true);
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
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  return (
    <div className="settings-panel-stack" onKeyDown={(event) => {
      if (event.key !== "Escape" || !removeTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (!pending) cancelRemoval();
    }}>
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
              aria-label={`${member.role ? "Remove" : "Add"} ${member.name}`} disabled={pending || guestPending || Boolean(removeTarget)}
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
      {channel.visibility === "private" && channel.kind !== "forum" && <ManageGuestAccess key={channel.id} channelId={channel.id} channelName={channel.name}
        shared={Boolean(channel.sharedWith)} active={active} paused={communityMode} blocked={pending || Boolean(removeTarget)}
        onSessionExpired={onSessionExpired} onPendingChange={guestPendingChange} />}
    </div>
  );
}
