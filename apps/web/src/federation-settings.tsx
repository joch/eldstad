import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { FederationManagement, FederationParticipant, FederationRelationship } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { useTimeFormatters } from "./time-format";

type SettingsCallbacks = {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
};

type Action = (update: (signal: AbortSignal) => Promise<void>, success: string) => Promise<void>;

export function useFederationPanel<T>(active: boolean, load: (signal: AbortSignal) => Promise<T>,
  { onChanged, onPendingChange, onSessionExpired }: SettingsCallbacks,
) {
  const [data, setData] = useState<T>();
  const [loadError, setLoadError] = useState("");
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [pending, setPending] = useState(false);
  const writing = useRef<AbortController>(null);
  const readRevision = useRef(0);
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);

  const read = useCallback(async (controller: AbortController) => {
    const revision = ++readRevision.current;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    try {
      const result = await load(signal);
      if (controller.signal.aborted || revision !== readRevision.current) return;
      setData(result);
      setLoadError("");
    } catch (error) {
      if (controller.signal.aborted || revision !== readRevision.current) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setLoadError(messageForError(error, "Could not load federation settings."));
    }
  }, [load, onSessionExpired]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let reading = false;
    async function reload() {
      if (reading || writing.current || controller.signal.aborted) return;
      reading = true;
      try {
        await read(controller);
      } finally {
        reading = false;
      }
    }

    refreshRef.current = () => void reload();
    const refreshWhileVisible = () => { if (!document.hidden) void reload(); };
    const timer = window.setInterval(refreshWhileVisible, 3_000);
    window.addEventListener("focus", reload);
    window.addEventListener("online", reload);
    document.addEventListener("visibilitychange", refreshWhileVisible);
    void reload();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", reload);
      document.removeEventListener("visibilitychange", refreshWhileVisible);
    };
  }, [active, read]);

  useEffect(() => () => {
    if (!writing.current) return;
    writing.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  const act: Action = async (update, success) => {
    if (writing.current || loadError) return;
    const controller = new AbortController();
    writing.current = controller;
    readRevision.current += 1;
    setPending(true);
    setFeedback(undefined);
    onPendingChange(true);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
      await update(signal);
      if (controller.signal.aborted) return;
      setFeedback({ text: success });
      onChanged();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        onSessionExpired();
        return;
      }
      setFeedback({ error: true, text: messageForError(error, "Could not update federation settings. Try again.") });
    } finally {
      if (!controller.signal.aborted) {
        await read(controller);
        if (!controller.signal.aborted) {
          setPending(false);
          onPendingChange(false);
        }
      }
      writing.current = null;
    }
  };

  return { data, loadError, refresh, feedback, act, pending };
}

export function FederationLoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={onRetry}>Try again</button>
  </div>;
}

export function FederationFeedback({ feedback }: { feedback?: { text: string; error?: boolean } }) {
  return feedback && <p className={feedback.error ? "form-error" : "members-notice"}
    role={feedback.error ? "alert" : "status"}>{feedback.text}</p>;
}

const partnerHistory = "Partner participants can read messages in threads opened since the share became active.";
const hostHistory = "Host participants get the channel’s full history.";

const relationshipLabels: Record<Exclude<FederationRelationship["state"], "pending">, string> = {
  approving: "Connecting…",
  active: "Connected",
  declining: "Declining…",
  declined: "Declined",
  disconnecting: "Disconnect pending at host",
  disconnected: "Disconnected",
  expired: "Expired",
};

export function federationRelationshipStatus({ side, state }: Pick<FederationRelationship, "side" | "state">) {
  if (state === "pending") return side === "partner" ? "Needs your approval" : "Awaiting partner approval";
  return relationshipLabels[state];
}

export function hasOpenFederation({ state }: FederationRelationship) {
  return state === "pending" || state === "approving" || state === "active" || state === "declining" || state === "disconnecting";
}

const participantStatus: Record<FederationParticipant["state"], string> = {
  invited: "Invited",
  joining: "Joining…",
  active: "Has access",
  removing: "Removal pending at host",
  removed: "Removed",
  declined: "Declined",
  expired: "Expired",
};

function canRemove({ state }: FederationParticipant) {
  return state === "active" || state === "invited" || state === "joining";
}

function FederationConfirmation({ label, pending, children, onCancel, onConfirm }: {
  label: string;
  pending: boolean;
  children: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return <div className="member-confirmation" role="group" aria-label={`Confirm ${label.toLowerCase()}`}
    onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!pending) onCancel();
    }}>
    <p>{children}</p>
    <div className="members-row-actions">
      <button type="button" className="secondary" ref={cancel} disabled={pending} onClick={onCancel}>Cancel</button>
      <button type="button" className="primary" disabled={pending} onClick={onConfirm}>{label}</button>
    </div>
  </div>;
}

function FederationMembers({ relationship, invitees, pending, act }: {
  relationship: FederationRelationship;
  invitees: FederationManagement["invitees"];
  pending: boolean;
  act: Action;
}) {
  const selectId = useId();
  const [selection, setSelection] = useState("");
  const [removal, setRemoval] = useState<string>();
  const blocked = new Set(relationship.members.filter((member) => member.side === relationship.side
    && (canRemove(member) || member.state === "removing")).map(({ userId }) => userId));
  const options = invitees.filter(({ id }) => !blocked.has(id));
  const selected = options.find(({ id }) => id === selection);
  const nameCounts = new Map<string, number>();
  for (const { name } of invitees) {
    const key = name.toLocaleLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!relationship.canInvite || !selected) return;
    void act(async (signal) => {
      await api.inviteFederationMember(relationship.id, selected.id, signal);
      if (!signal.aborted) setSelection("");
    }, `Invitation for ${selected.name} saved.`);
  }

  function remove(member: FederationParticipant) {
    void act(async (signal) => {
      await api.removeFederationMember(relationship.id, member.id, signal);
      if (!signal.aborted) setRemoval(undefined);
    }, `Removal of ${member.name} requested.`);
  }

  return <>
    <div className="federation-roster">
      <h5>Participants</h5>
      {!relationship.members.length && <p className="input-hint">No participants yet.</p>}
      {relationship.members.length > 0 && <ul className="security-list">
        {relationship.members.map((member) => {
          const own = member.side === relationship.side;
          const action = member.state === "active" ? "Remove access" : "Cancel invitation";
          return <li className="security-row" key={member.id}>
            <div className="security-row-details">
              <strong>{member.name}</strong>
              <small>{own ? "Your workspace" : relationship.peerName} · {participantStatus[member.state]}</small>
            </div>
            {own && member.removable && canRemove(member) && (removal === member.id
              ? <FederationConfirmation label={action} pending={pending} onCancel={() => setRemoval(undefined)}
                onConfirm={() => remove(member)}>{member.state === "active"
                  ? `${member.name} will lose access to this channel.`
                  : `Cancel the invitation for ${member.name}?`}</FederationConfirmation>
              : <button type="button" className="secondary" disabled={pending} aria-label={`${action} for ${member.name}`}
                onClick={() => setRemoval(member.id)}>{action}</button>)}
          </li>;
        })}
      </ul>}
    </div>
    {!relationship.canInvite && relationship.side === "host" && <p className="input-hint">
      A workspace owner or admin who belongs to this channel can invite host participants.
    </p>}
    {relationship.canInvite && options.length > 0 && <form className="channel-form" onSubmit={invite}>
      <label htmlFor={selectId}>Invite someone from your workspace</label>
      <select id={selectId} value={selected?.id ?? ""} disabled={pending} onChange={(event) => setSelection(event.currentTarget.value)}>
        <option value="" disabled>Choose a person</option>
        {options.map(({ id, name, email }) => <option value={id} key={id}>
          {(nameCounts.get(name.toLocaleLowerCase()) ?? 0) > 1 ? `${name} · ${email}` : name}
        </option>)}
      </select>
      <button type="submit" className="primary" disabled={!selected || pending}>Invite member</button>
    </form>}
  </>;
}

function FederationRelationshipCard({ relationship, invitees, act, pending }: {
  relationship: FederationRelationship;
  invitees: FederationManagement["invitees"];
  act: Action;
  pending: boolean;
}) {
  const [confirm, setConfirm] = useState<"disconnect" | "decline">();
  const { dateTime } = useTimeFormatters();
  const { id, side, state, peerName, peerOrigin, channelName, channelDescription, expiresAt, closedAt, closedBy } = relationship;
  const incomingProposal = state === "pending" && side === "partner";
  const outgoingProposal = state === "pending" && side === "host";
  const disconnectLabel = outgoingProposal ? "Withdraw proposal" : "Disconnect share";

  function decide(decision: "approve" | "decline" | "disconnect") {
    const status = decision === "approve" ? "Approval saved." : decision === "decline" ? "Decline saved."
      : outgoingProposal ? "Withdrawal requested." : "Disconnection requested.";
    void act(async (signal) => {
      await api.decideFederation(id, decision, signal);
      if (!signal.aborted) setConfirm(undefined);
    }, status);
  }

  return <li className="federation-card">
    <header>
      <h4>#{channelName}</h4>
      <span className="input-hint">{federationRelationshipStatus(relationship)}</span>
    </header>
    <p>{side === "partner" ? "Hosted by" : "Partner workspace"} <strong>{peerName}</strong>
      {peerOrigin !== peerName && <> <span className="input-hint">{peerOrigin}</span></>}</p>
    {channelDescription && <p>{channelDescription}</p>}
    {state === "pending" && <p className="input-hint">Proposal expires <time dateTime={expiresAt}>{dateTime.format(new Date(expiresAt))}</time>.</p>}
    {state === "disconnected" && closedAt && <p className="input-hint">Disconnected{closedBy && ` by ${closedBy}`} on{" "}
      <time dateTime={closedAt}>{dateTime.format(new Date(closedAt))}</time>.</p>}
    {incomingProposal && <>
      <p>{peerName} proposes sharing this channel with your workspace. After approval, your workspace owners and admins can invite your workspace members.</p>
      <p className="input-hint">{partnerHistory} {hostHistory}</p>
      {confirm === "decline" ? <FederationConfirmation label="Decline proposal" pending={pending}
        onCancel={() => setConfirm(undefined)} onConfirm={() => decide("decline")}>
        Decline the proposal from {peerName}?
      </FederationConfirmation> : <div className="security-actions">
        <button type="button" className="primary" disabled={pending} onClick={() => decide("approve")}>Approve share</button>
        <button type="button" className="secondary" disabled={pending} onClick={() => setConfirm("decline")}>Decline proposal</button>
      </div>}
    </>}
    {state === "active" && <FederationMembers relationship={relationship} invitees={invitees} pending={pending} act={act} />}
    {(state === "active" || outgoingProposal) && (confirm === "disconnect"
      ? <FederationConfirmation label={disconnectLabel} pending={pending} onCancel={() => setConfirm(undefined)}
        onConfirm={() => decide("disconnect")}>{outgoingProposal
          ? `Withdraw the proposal to ${peerName}?`
          : "Partner participants will lose access to this shared channel."}</FederationConfirmation>
      : <div className="security-actions">
        <button type="button" className="secondary" disabled={pending} onClick={() => setConfirm("disconnect")}>{disconnectLabel}</button>
      </div>)}
  </li>;
}

export function WorkspaceFederation({ active, ...callbacks }: SettingsCallbacks & { active: boolean }) {
  const installationIdField = useId();
  const { data, loadError, refresh, act, feedback, pending } = useFederationPanel(active, api.federationManagement, callbacks);
  if (loadError) return <div className="settings-panel-stack">
    <FederationFeedback feedback={feedback} />
    <FederationLoadError error={loadError} onRetry={refresh} />
  </div>;
  if (!data) return <p role="status">Loading federation settings…</p>;

  const relationships = [...data.relationships].sort((left, right) =>
    Number(hasOpenFederation(right)) - Number(hasOpenFederation(left)));
  return <div className="settings-panel-stack" aria-busy={pending}>
    <FederationFeedback feedback={feedback} />
    <div className="channel-form">
      <label htmlFor={installationIdField}>Installation ID</label>
      <input id={installationIdField} value={data.installationId} readOnly spellCheck={false} />
    </div>
    {!relationships.length && <p>{data.peers.length
      ? "No managed shares yet. Open a private channel’s Sharing settings to propose a share."
      : "No partner workspaces are configured for managed sharing."}</p>}
    {relationships.length > 0 && <ul className="federation-cards" aria-label="Channel shares">
      {relationships.map((relationship) => <FederationRelationshipCard key={relationship.id} relationship={relationship}
        invitees={data.invitees} act={act} pending={pending} />)}
    </ul>}
  </div>;
}

export function FederationInvitations({ active, ...callbacks }: SettingsCallbacks & { active: boolean }) {
  const { dateTime } = useTimeFormatters();
  const { data, loadError, refresh, act, feedback, pending } = useFederationPanel(active, api.federationInvitations, callbacks);
  if (loadError) return <div className="settings-panel-stack">
    <FederationFeedback feedback={feedback} />
    <FederationLoadError error={loadError} onRetry={refresh} />
  </div>;
  if (!data) return <p role="status">Loading invitations…</p>;
  return <div className="settings-panel-stack" aria-busy={pending}>
    <FederationFeedback feedback={feedback} />
    {!data.invitations.length && <p>No shared channel invitations.</p>}
    {data.invitations.length > 0 && <ul className="federation-cards" aria-label="Shared channel invitations">
      {data.invitations.map(({ id, channelName, channelDescription, workspaceName, side, state, expiresAt }) => <li className="federation-card" key={id}>
        <header>
          <h4>#{channelName}</h4>
          {state === "joining" && <span className="input-hint" role="status">Joining…</span>}
        </header>
        <p>{side === "partner" ? "Hosted by" : "Shared with"} <strong>{workspaceName}</strong></p>
        {channelDescription && <p>{channelDescription}</p>}
        <p>{side === "partner" ? "You can read messages in threads opened since the share became active." : "You can read the channel’s full history."}</p>
        {state === "invited" && <>
          <p className="input-hint">Invitation expires <time dateTime={expiresAt}>{dateTime.format(new Date(expiresAt))}</time>.</p>
          <div className="security-actions">
            <button type="button" className="primary" disabled={pending}
              onClick={() => void act((signal) => api.decideFederationInvitation(id, "accept", signal),
                "Acceptance saved. The channel will appear when access is ready.")}>Accept invitation</button>
            <button type="button" className="secondary" disabled={pending}
              onClick={() => void act((signal) => api.decideFederationInvitation(id, "decline", signal),
                "Invitation declined.")}>Decline invitation</button>
          </div>
        </>}
      </li>)}
    </ul>}
  </div>;
}
