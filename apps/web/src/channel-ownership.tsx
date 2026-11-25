import { useEffect, useRef, useState } from "react";
import type { ChatChannel, ChatPerson } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { OptionPicker } from "./search-channel-picker";

export function ChannelOwnership({ channel, pending, onTransfer, onSessionExpired }: {
  channel: ChatChannel;
  pending: boolean;
  onTransfer: (member: ChatPerson) => Promise<void>;
  onSessionExpired: () => void;
}) {
  const lifetime = useRef<AbortController>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [members, setMembers] = useState<ChatPerson[]>();
  const [memberId, setMemberId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const member = members?.find(({ id }) => id === memberId);

  async function load(signal: AbortSignal) {
    setLoadError("");
    try {
      const { members } = await api.channelOwnershipChoices(channel.id, signal);
      if (!signal.aborted) setMembers(members);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load eligible channel members. Try again."));
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [channel.id, onSessionExpired]);

  useEffect(() => {
    if (confirming) cancelButton.current?.focus();
  }, [confirming]);

  function cancel() {
    setConfirming(false);
    setError("");
    requestAnimationFrame(() => reviewButton.current?.focus());
  }

  async function confirmTransfer() {
    const signal = lifetime.current?.signal;
    if (!signal || !member || pending) return;
    setError("");
    try {
      await onTransfer(member);
    } catch (cause) {
      if (!signal.aborted) setError(messageForError(cause, "Could not transfer channel ownership. Try again."));
    }
  }

  if (loadError) return <div className="members-list-error">
    <p className="form-error" role="alert">{loadError}</p>
    <button type="button" className="secondary" onClick={() => {
      const signal = lifetime.current?.signal;
      if (signal) void load(signal);
    }}>Try again</button>
  </div>;

  if (!members) return <p role="status">Loading channel members…</p>;
  if (!members.length) return <p className="members-notice">There are no other eligible channel members.</p>;

  return <div className="settings-panel-stack" onKeyDown={(event) => {
    if (event.key !== "Escape" || !confirming) return;
    event.preventDefault();
    event.stopPropagation();
    if (!pending) cancel();
  }}>
    <form className="channel-form" onSubmit={(event) => {
      event.preventDefault();
      if (member && !confirming && !pending) setConfirming(true);
    }}>
      <OptionPicker label="New channel owner" value={memberId} onChange={setMemberId} disabled={confirming || pending} stacked
        options={[{ id: "", label: "Choose a member" }, ...members.map(({ id, name }) => ({ id, label: name }))]} />
      <button type="submit" className="primary" ref={reviewButton} disabled={!member || confirming || pending}>Review transfer</button>
    </form>
    {confirming && member && <div className="member-confirmation channel-ownership-confirmation" role="group" aria-label="Confirm ownership transfer">
      <p>Transfer ownership of <strong>#{channel.name}</strong> to <strong>{member.name}</strong>?</p>
      <p>{member.name} will manage channel settings. You’ll stay in the channel as a member.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="members-row-actions">
        <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={cancel}>Cancel</button>
        <button type="button" className="primary" disabled={pending} onClick={() => void confirmTransfer()}>
          {pending ? "Transferring…" : "Transfer ownership"}
        </button>
      </div>
    </div>}
  </div>;
}
