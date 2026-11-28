import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode, RefObject } from "react";
import type { ChannelPerson, ChatChannel, FederationChannel, WorkspaceRole } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { FederationFeedback, FederationLoadError, federationRelationshipStatus, hasOpenFederation, useFederationPanel } from "./federation-settings";
import { useTimeFormatters } from "./time-format";

type DialogCallbacks = { onClose: () => void; onSessionExpired: () => void };

function SharingDialog({ title, dialog, onClose, children }: {
  title: string;
  dialog: RefObject<HTMLDialogElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <dialog className="members-dialog" ref={dialog} aria-labelledby="channel-sharing-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => event.stopPropagation()}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <h2 id="channel-sharing-title">{title}</h2>
          <button type="button" className="icon-button" aria-label="Close dialog" onClick={onClose}>×</button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function useSharingDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController>(null);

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

  return { dialog, lifetime };
}

export function ShareInviteLink({ url }: { url: string }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [copyStatus, setCopyStatus] = useState("");

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus("Invite link copied.");
    } catch {
      input.current?.focus();
      input.current?.select();
      setCopyStatus("Copy the selected link.");
    }
  }

  return (
    <div className="members-issued">
      <label htmlFor={id}>Invite link</label>
      <div className="members-input-row">
        <input id={id} type="url" ref={input} value={url} readOnly autoComplete="off" spellCheck={false} />
        <button type="button" className="secondary" onClick={() => void copyLink()}>Copy link</button>
      </div>
      {copyStatus && <p role="status">{copyStatus}</p>}
    </div>
  );
}

export function ChannelSharing({ channel, active, workspaceRole, canManageFederation, onOpenFederation, onChanged, onSessionExpired, onPendingChange }: {
  channel: ChatChannel;
  active: boolean;
  workspaceRole: WorkspaceRole;
  canManageFederation: boolean;
  onOpenFederation: () => void;
  onChanged: () => void;
  onSessionExpired: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const { id: channelId, visibility } = channel;
  const { dateTime } = useTimeFormatters();
  const workspaceId = useId();
  const [target, setTarget] = useState("");
  const [issuedInvite, setIssuedInvite] = useState<{ id: string; url: string }>();
  const [revokeId, setRevokeId] = useState<string>();
  const load = useCallback(async (signal: AbortSignal) => {
    const [management, legacy] = await Promise.all([
      canManageFederation ? api.federationManagement(signal) : Promise.resolve(undefined),
      workspaceRole === "owner" ? api.channelShare(channelId, signal) : Promise.resolve({ share: null }),
    ]);
    const managedShare = management?.relationships.find((relationship) =>
      relationship.channelId === channelId && hasOpenFederation(relationship));
    const peers = management?.peers ?? [];
    let roster: ChannelPerson[] | undefined;
    if (!legacy.share && !managedShare && peers.length && visibility === "private") {
      roster = (await api.channelPeople(channelId, false, signal)).people;
    }
    return { peers, share: legacy.share, managedShare, roster };
  }, [canManageFederation, channelId, visibility, workspaceRole]);
  const { data, loadError, refresh, act, feedback, pending } = useFederationPanel(active, load,
    { onChanged, onPendingChange, onSessionExpired });

  if (loadError) return <div className="settings-panel-stack">
    <FederationFeedback feedback={feedback} />
    <FederationLoadError error={loadError} onRetry={refresh} />
  </div>;
  if (!data) return <p role="status">Loading sharing settings…</p>;

  const { peers, share, managedShare, roster } = data;
  const peer = peers.find(({ id }) => id === target);
  const containsGuests = roster?.some(({ role }) => role === "guest");

  function propose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!peer || !roster || containsGuests) return;
    void act((signal) => api.proposeFederation(channelId, peer.id, roster.map(({ id }) => id), signal), "Share proposal saved.");
  }

  function createLegacyShare() {
    void act(async (signal) => {
      const issued = await api.createChannelShare(channelId, signal);
      if (!signal.aborted) setIssuedInvite({ id: issued.share.id, url: issued.url });
    }, "Invite link created.");
  }

  function revokeLegacyShare() {
    void act(async (signal) => {
      await api.revokeChannelShare(channelId, signal);
      if (!signal.aborted) {
        setIssuedInvite(undefined);
        setRevokeId(undefined);
      }
    }, "Sharing ended.");
  }

  return <div className="settings-panel-stack" aria-busy={pending}>
    <FederationFeedback feedback={feedback} />
    {share ? <>
      {share.state === "active" ? <p>Shared with <strong>{share.peerName ?? "another workspace"}</strong>.</p>
        : <div className="channel-form">
          <p>Waiting for the other workspace to join.</p>
          <p className="input-hint">Send the link to the workspace owner. They can paste it using the <strong>+</strong> beside <strong>Shared channels</strong>.</p>
          {issuedInvite?.id === share.id && <ShareInviteLink url={issuedInvite.url} />}
          <p className="input-hint">This invite expires <time dateTime={share.expiresAt}>{dateTime.format(new Date(share.expiresAt))}</time>.</p>
        </div>}
      {revokeId === share.id ? <div className="member-confirmation" role="group" aria-label="Confirm ending channel sharing">
        <p>{share.state === "active" ? "The other workspace will lose access to this channel." : "This link will stop working."}</p>
        <div className="members-row-actions">
          <button type="button" className="secondary" disabled={pending} onClick={() => setRevokeId(undefined)}>Cancel</button>
          <button type="button" className="primary" disabled={pending} onClick={revokeLegacyShare}>
            {share.state === "active" ? "Disconnect workspace" : "Revoke invite"}
          </button>
        </div>
      </div> : <div>
        <button type="button" className="secondary" disabled={pending} onClick={() => setRevokeId(share.id)}>
          {share.state === "active" ? "Disconnect workspace" : "Revoke invite"}
        </button>
      </div>}
    </> : managedShare ? <>
      <p><strong>{managedShare.peerName}</strong> · {federationRelationshipStatus(managedShare)}</p>
      <div><button type="button" className="secondary" disabled={pending} onClick={onOpenFederation}>
        Open workspace federation settings
      </button></div>
    </> : peers.length && roster ? <>
      <div className="federation-roster">
        <h4>Current channel members</h4>
        <ul className="security-list">
          {roster.map(({ id, name, role }) => <li className="security-row" key={id}>
            <strong>{name}</strong>
            <span className="input-hint">{role === "owner" ? "Channel owner" : role === "guest" ? "Guest" : "Member"}</span>
          </li>)}
        </ul>
      </div>
      <form className="channel-form" onSubmit={propose}>
        <p>Proposing records your workspace’s approval. Once the partner approves, your workspace owners and admins in this channel can invite host participants.</p>
        <p id={workspaceId + "-history"} className="input-hint">Partner participants can read messages in threads opened since the share became active.</p>
        {containsGuests && <p className="input-hint">Remove channel guests before proposing a share.</p>}
        <label htmlFor={workspaceId}>Partner workspace</label>
        <select id={workspaceId} value={peer?.id ?? ""} disabled={pending || containsGuests}
          aria-describedby={workspaceId + "-history"} onChange={(event) => setTarget(event.currentTarget.value)}>
          <option value="" disabled>Choose a workspace</option>
          {peers.map(({ id, origin }) => <option key={id} value={id}>{origin}</option>)}
        </select>
        <button type="submit" className="primary" disabled={pending || containsGuests || !peer}>Propose share</button>
      </form>
    </> : peers.length ? <p>Choose a private channel to propose a share with a partner workspace.</p>
      : workspaceRole === "owner" ? <div className="channel-form">
        <p className="input-hint">The other workspace will see new messages and threads from people after it joins.</p>
        <button type="button" className="primary" disabled={pending} onClick={createLegacyShare}>Create invite</button>
      </div> : <p>No partner workspaces are configured for managed sharing.</p>}
  </div>;
}

export function JoinSharedChannel({ onJoined, onClose, onSessionExpired }: DialogCallbacks & {
  onJoined: (channel: FederationChannel) => void;
}) {
  const { dialog, lifetime } = useSharingDialog();
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    const fields = new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    setError("");
    try {
      const { channel } = await api.joinSharedChannel(String(fields.get("url") ?? "").trim(), signal);
      if (!signal.aborted) onJoined(channel);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not reach the workspace. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <SharingDialog title="Join a shared channel" dialog={dialog} onClose={onClose}>
      <form className="channel-form" onSubmit={(event) => void submit(event)}>
        <label htmlFor="shared-channel-link">Invite link</label>
        <input id="shared-channel-link" name="url" type="url" maxLength={2_048} required
          autoFocus autoComplete="off" spellCheck={false} aria-describedby="shared-channel-link-hint" />
        <p className="input-hint" id="shared-channel-link-hint">Paste the invite from the channel owner. You’ll join with your Eldstad account in this workspace.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={pending}>{pending ? "Joining…" : "Join channel"}</button>
      </form>
    </SharingDialog>
  );
}
