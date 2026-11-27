import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode, RefObject } from "react";
import type { ChatChannel, FederationChannel, FederationShare } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { hourCycleOptions } from "./clock-format";
import { useTimeFormat } from "./time-format";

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

export function ChannelSharing({ channel, active, onSessionExpired, onPendingChange }: {
  channel: ChatChannel;
  active: boolean;
  onSessionExpired: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const timeFormat = useTimeFormat();
  const lifetime = useRef<AbortController>(null);
  const [share, setShare] = useState<FederationShare | null>();
  const [issuedInvite, setIssuedInvite] = useState<{ id: string; url: string }>();
  const [pending, setPending] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const sending = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    setConfirmRevoke(false);
  }, [share?.id, share?.state]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    async function load() {
      if (signal.aborted || sending.current || refreshing) return;
      refreshing = true;
      const current = revision.current;
      try {
        const result = await api.channelShare(channel.id, signal);
        if (signal.aborted || current !== revision.current) return;
        setShare(result.share);
        if (result.share?.state !== "pending") setIssuedInvite(undefined);
        setLoadError("");
      } catch (cause) {
        if (signal.aborted || current !== revision.current) return;
        if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
        else setLoadError(messageForError(cause, "Could not load sharing settings."));
      } finally {
        refreshing = false;
      }
    }
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 3_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [active, channel.id, onSessionExpired]);

  async function update(action: "create" | "revoke") {
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    revision.current += 1;
    sending.current = true;
    setPending(true);
    onPendingChange(true);
    setError("");
    try {
      if (action === "create") {
        const issued = await api.createChannelShare(channel.id, signal);
        if (signal.aborted) return;
        setShare(issued.share);
        setIssuedInvite({ id: issued.share.id, url: issued.url });
      } else {
        await api.revokeChannelShare(channel.id, signal);
        if (signal.aborted) return;
        setShare(null);
        setIssuedInvite(undefined);
        setConfirmRevoke(false);
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update sharing. Try again."));
    } finally {
      sending.current = false;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  return (
    <div className="settings-panel-stack">
      {loadError ? <p className="form-error" role="alert">{loadError}</p> : share === undefined
        ? <p role="status">Loading sharing settings…</p>
        : share === null ? <div className="channel-form">
          <p className="input-hint">The other workspace will see new messages and threads from people after it joins.</p>
          <button type="button" className="primary" disabled={pending} onClick={() => void update("create")}>
            {pending ? "Creating invite…" : "Create invite"}
          </button>
        </div> : <>
          {share.state === "active" ? <p role="status">Shared with <strong>{share.peerName ?? "another workspace"}</strong>.</p>
            : <div className="channel-form">
              <p role="status">Waiting for the other workspace to join.</p>
              <p className="input-hint">Send the link to the workspace owner. They can paste it using the <strong>+</strong> beside <strong>Shared channels</strong>.</p>
              {issuedInvite?.id === share.id && <ShareInviteLink url={issuedInvite.url} />}
              <p className="input-hint">This invite expires {new Date(share.expiresAt).toLocaleString(undefined, hourCycleOptions(timeFormat))}.</p>
            </div>}
          {confirmRevoke ? <div className="member-confirmation" role="group" aria-label="Confirm ending channel sharing">
            {share.state === "active" && <p>The other workspace will lose access to this channel.</p>}
            <div className="members-row-actions">
              <button type="button" className="secondary" disabled={pending} onClick={() => setConfirmRevoke(false)}>Keep sharing</button>
              <button type="button" className="primary" disabled={pending} onClick={() => void update("revoke")}>
                {share.state === "active" ? "Disconnect workspace" : "Revoke invite"}
              </button>
            </div>
          </div> : <div>
            <button type="button" className="secondary" onClick={() => setConfirmRevoke(true)}>
              {share.state === "active" ? "Disconnect workspace" : "Revoke invite"}
            </button>
          </div>}
        </>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  );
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
