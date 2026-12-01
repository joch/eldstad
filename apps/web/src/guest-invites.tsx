import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatChannel } from "@eldstad/protocol";
import { ApiError, messageForError, post, request, requestResponse } from "./api";
import type { CompanySso, CompanySsoResult } from "./api";
import { ShareInviteLink } from "./channel-sharing";
import { Brand } from "./chat";
import { CompanySsoAction } from "./company-sso";
import { GoogleAction } from "./google-auth";
import { OptionPicker } from "./search-channel-picker";
import { useTimeFormatters } from "./time-format";
import "./guest-invites.css";

type Invitation = { id: string; email: string; expiresAt: string };
type Guest = { id: string; name: string; email: string; joinedAt: string };
type GuestAccess = { invitations: Invitation[]; guests: Guest[] };
type InvitationInfo = { channel: { id: string; name: string }; email: string; verificationByEmail: boolean };
type IssuedInvitation = { invitation: Invitation; url: string };
type GuestChange = { kind: "invitations"; entry: Invitation } | { kind: "members"; entry: Guest };

type GuestAccessControls = {
  active: boolean;
  blocked: boolean;
  paused?: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
};

export function WorkspaceGuestAccess({ channels, pending, paused, ...controls }: GuestAccessControls & {
  channels: readonly ChatChannel[];
  pending: boolean;
}) {
  const headingId = useId();
  const [channelId, setChannelId] = useState("");
  const eligible = channels.filter(({ canManageMembers, sharedWith }) => canManageMembers && !sharedWith);
  const channel = eligible.find(({ id }) => id === channelId);

  return <section className="members-group workspace-guest-access" aria-labelledby={headingId}>
    <header className="people-section-header">
      <div>
        <h3 id={headingId}>Guests</h3>
        <p className="members-notice">{paused ? "New guest invitations and guest posting are paused in this community." : eligible.length
          ? "Guests can read and post in one private channel from the time they join."
          : "You can invite guests to private channels you own with sharing turned off."}</p>
      </div>
      {eligible.length > 0 && <OptionPicker label="Guest channel" stacked hideLabel value={channel?.id ?? ""} disabled={controls.blocked || pending}
        options={[{ id: "", label: channel ? "Clear selection" : "Choose a channel" },
          ...eligible.map(({ id, name }) => ({ id, label: `#${name}` }))]} onChange={setChannelId} />}
    </header>
    {channel && <ManageGuestAccess key={channel.id} channelId={channel.id} channelName={channel.name}
      shared={false} paused={paused} embedded {...controls} />}
  </section>;
}

export function ManageGuestAccess({ channelId, channelName, shared, active, blocked, paused, embedded = false, onPendingChange, onSessionExpired }: GuestAccessControls & {
  channelId: string;
  channelName: string;
  shared: boolean;
  embedded?: boolean;
}) {
  const { dateTime } = useTimeFormatters();
  const inputId = useId();
  const headingId = useId();
  const path = `/api/chat/channels/${encodeURIComponent(channelId)}/guest-access`;
  const mutation = useRef<AbortController | null>(null);
  const loadRequest = useRef<AbortController | null>(null);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const inviteField = useRef<HTMLInputElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const confirmTrigger = useRef<HTMLButtonElement | null>(null);
  const [access, setAccess] = useState<GuestAccess>();
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState("");
  const [issued, setIssued] = useState<IssuedInvitation>();
  const [confirmation, setConfirmation] = useState<GuestChange>();
  const [pending, setPending] = useState(false);
  const busy = blocked || pending;
  const empty = access && !access.guests.length && !access.invitations.length;

  const load = useCallback(async () => {
    if (mutation.current) return;
    loadRequest.current?.abort();
    const controller = new AbortController();
    loadRequest.current = controller;
    setLoadError("");
    try {
      const result = await request<GuestAccess>(path, { signal: controller.signal });
      if (!controller.signal.aborted) {
        setAccess(result);
        setIssued((previous) => previous && result.invitations.some(({ id }) => id === previous.invitation.id) ? previous : undefined);
        setConfirmation((previous) => {
          if (!previous) return undefined;
          const entries = previous.kind === "invitations" ? result.invitations : result.guests;
          return entries.some(({ id }) => id === previous.entry.id) ? previous : undefined;
        });
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load guest access. Try again."));
    }
  }, [path, onSessionExpired]);

  useEffect(() => {
    if (!active || shared) return;
    void load();
    const refresh = () => void load();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      loadRequest.current?.abort();
    };
  }, [active, load, shared]);

  useEffect(() => () => {
    if (mutation.current) {
      mutation.current.abort();
      onPendingChange(false);
    }
  }, [onPendingChange]);
  useEffect(() => { if (editing) inviteField.current?.focus(); }, [editing]);
  useEffect(() => { if (confirmation) confirmCancel.current?.focus(); }, [confirmation]);

  async function update(action: (signal: AbortSignal) => Promise<void>, fallback: string) {
    if (busy || mutation.current) return;
    loadRequest.current?.abort();
    const controller = new AbortController();
    mutation.current = controller;
    setPending(true);
    onPendingChange(true);
    setError("");
    setNotice("");
    try {
      await action(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, fallback));
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = email.trim();
    if (!address || !editing || paused) return;
    await update(async (signal) => {
      const result = await post<IssuedInvitation>(path, { email: address }, signal);
      if (signal.aborted) return;
      setAccess((previous) => previous && { ...previous, invitations: [result.invitation, ...previous.invitations] });
      setIssued(result);
      setEmail("");
      setEditing(false);
      setNotice("Guest invitation created.");
      requestAnimationFrame(() => inviteButton.current?.focus());
    }, "Could not create the guest invitation. Try again.");
  }

  function dismiss() {
    setConfirmation(undefined);
    setError("");
    confirmTrigger.current?.focus();
  }

  async function revoke(change: GuestChange) {
    await update(async (signal) => {
      await requestResponse(`${path}/${change.kind}/${encodeURIComponent(change.entry.id)}`, { method: "DELETE", signal });
      if (signal.aborted) return;
      if (change.kind === "invitations") {
        setAccess((previous) => previous && { ...previous,
          invitations: previous.invitations.filter(({ id }) => id !== change.entry.id) });
        setIssued((previous) => previous?.invitation.id === change.entry.id ? undefined : previous);
        setNotice("Guest invitation canceled.");
      } else {
        setAccess((previous) => previous && { ...previous, guests: previous.guests.filter(({ id }) => id !== change.entry.id) });
        setNotice(`${change.entry.name} no longer has access to #${channelName}.`);
      }
      setConfirmation(undefined);
      requestAnimationFrame(() => inviteButton.current?.focus());
    }, "Could not update guest access. Try again.");
  }

  function confirm(change: GuestChange, trigger: HTMLButtonElement) {
    confirmTrigger.current = trigger;
    setConfirmation(change);
    setError("");
    setNotice("");
  }

  function closeEditor() {
    setEditing(false);
    setEmail("");
    setError("");
    inviteButton.current?.focus();
  }

  function confirmationFor(change: GuestChange) {
    if (confirmation?.kind !== change.kind || confirmation.entry.id !== change.entry.id) return null;
    const invitation = change.kind === "invitations";
    return <div className="member-confirmation" role="group" aria-label={invitation ? "Confirm canceling guest invitation" : "Confirm removing guest access"}>
      <p>{invitation ? `Cancel the guest invitation for ${change.entry.email}?`
        : `Remove ${change.entry.name}’s access to #${channelName}? Their messages will stay in the channel.`}</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="members-row-actions">
        <button ref={confirmCancel} type="button" className="secondary" disabled={busy} onClick={dismiss}>Back</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void revoke(change)}>
          {invitation ? "Cancel invitation" : "Remove guest access"}
        </button>
      </div>
    </div>;
  }

  return <section className="guest-access members-group" aria-labelledby={embedded ? undefined : headingId}
    aria-label={embedded ? `Guest access in #${channelName}` : undefined} onKeyDown={(event) => {
    if (event.key !== "Escape" || (!confirmation && !editing)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) {
      if (confirmation) dismiss();
      else closeEditor();
    }
  }}>
    <div className="guest-access-heading">
      {!embedded && <h3 id={headingId}>Guests</h3>}
      {embedded && empty && !loadError && <p className="members-notice">No guests or pending guest invitations.</p>}
      {!shared && !paused && <button ref={inviteButton} type="button" className="secondary" disabled={busy || !access || Boolean(confirmation)}
        onClick={() => {
          if (editing) closeEditor();
          else {
            setError("");
            setNotice("");
            setEditing(true);
          }
        }} aria-expanded={editing}>{editing ? "Close invite form" : "Invite a guest"}</button>}
    </div>
    {shared ? <p className="input-hint">Guest invitations are available in private channels with sharing turned off.</p> : <>
      {!embedded && <p className="input-hint">{paused ? "New guest invitations and guest posting are paused in this community."
        : "Guests can read and post in this channel from the time they join."}</p>}
      {editing && !paused && <form className={embedded ? "members-form people-invite-editor" : "members-form"} onSubmit={(event) => void invite(event)}>
        <label htmlFor={inputId}>Guest email</label>
        <div className="members-input-row">
          <input id={inputId} ref={inviteField} type="email" maxLength={254} autoComplete="email" required
            readOnly={busy} value={email} onChange={(event) => setEmail(event.currentTarget.value)} />
          <button className="primary" disabled={busy || !email.trim()}>{pending ? "Creating…" : "Create guest invitation"}</button>
        </div>
      </form>}
      {!confirmation && error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="members-notice" role="status">{notice}</p>}
      {issued && !paused && <div className="guest-issued">
        <p>Share this one-time link with <strong>{issued.invitation.email}</strong>.</p>
        <ShareInviteLink key={issued.invitation.id} url={issued.url} />
      </div>}
      {loadError ? <div className="members-list-error">
        <p className="form-error" role="alert">{loadError}</p>
        <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>Try again</button>
      </div> : !access ? <p className="members-notice" role="status">Loading guests…</p>
        : empty ? !embedded && <p className="members-notice">No guests or pending guest invitations.</p> : <>
          {access.guests.length > 0 && <ul className="members-list" aria-label="Guests with access">
            {access.guests.map((entry) => <li key={entry.id}>
              <div className="members-row">
                <div>
                  <div className="guest-access-name"><strong>{entry.name}</strong><span className="guest-access-label">Guest</span></div>
                  <p>{entry.email} · Joined <time dateTime={entry.joinedAt}>{dateTime.format(new Date(entry.joinedAt))}</time></p>
                </div>
                <button type="button" className="secondary" disabled={busy || Boolean(confirmation)}
                  aria-label={`Remove guest access for ${entry.name}`}
                  onClick={(event) => confirm({ kind: "members", entry }, event.currentTarget)}>Remove</button>
              </div>
              {confirmationFor({ kind: "members", entry })}
            </li>)}
          </ul>}
          {access.invitations.length > 0 && <ul className="members-list" aria-label="Pending guest invitations">
            {access.invitations.map((entry) => <li key={entry.id}>
              <div className="members-row">
                <div><strong>{entry.email}</strong><p>Invited · Expires <time dateTime={entry.expiresAt}>{dateTime.format(new Date(entry.expiresAt))}</time></p></div>
                <button type="button" className="secondary" disabled={busy || Boolean(confirmation)}
                  aria-label={`Cancel guest invitation for ${entry.email}`}
                  onClick={(event) => confirm({ kind: "invitations", entry }, event.currentTarget)}>Cancel invitation</button>
              </div>
              {confirmationFor({ kind: "invitations", entry })}
            </li>)}
          </ul>}
        </>}
    </>}
  </section>;
}

export function GuestInvitation({ token, verified = false, googleSignIn, companySso, googleError, ssoResult, onCreated }: {
  token: string;
  verified?: boolean;
  googleSignIn?: boolean;
  companySso?: CompanySso;
  googleError?: string;
  ssoResult?: CompanySsoResult;
  onCreated: (email: string, password: string) => Promise<void>;
}) {
  const ids = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const operation = useRef<AbortController | null>(null);
  const [invitation, setInvitation] = useState<InvitationInfo>();
  const [loadFailure, setLoadFailure] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [googlePending, setGooglePending] = useState(false);
  const [ssoPending, setSsoPending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const busy = pending || googlePending || ssoPending;
  const emailVerification = invitation?.verificationByEmail && !companySso?.required;
  const google = googleSignIn && !companySso?.required;

  useEffect(() => {
    if (verified) return;
    const controller = new AbortController();
    setInvitation(undefined);
    setLoadFailure("");
    void post<InvitationInfo>("/api/guest/invitation", { token }, controller.signal).then((info) => {
      if (!controller.signal.aborted) setInvitation(info);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setLoadFailure(messageForError(cause, "Could not open this guest invitation."));
    });
    return () => controller.abort();
  }, [attempt, token, verified]);

  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => { if (sent) heading.current?.focus(); }, [sent]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || operation.current) return;
    const fields = new FormData(event.currentTarget);
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setError("");
    try {
      if (verified) {
        const name = String(fields.get("name") ?? "").trim();
        const password = String(fields.get("password") ?? "");
        const { email } = await post<{ email: string }>("/api/guest/signup/complete", { token, name, password }, controller.signal);
        if (!controller.signal.aborted) await onCreated(email, password);
      } else if (emailVerification) {
        await requestResponse("/api/guest/signup/request", {
          method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
        });
        if (!controller.signal.aborted) setSent(true);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(messageForError(cause, verified ? "Could not accept the guest invitation. Try again." : "Could not send a verification link. Try again."));
      }
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <main className="gate">
    <div className="sign-in workspace-onboarding">
      <Brand />
      <div className="gate-heading">
        <h1 ref={heading} tabIndex={-1}>{verified ? "Finish joining as a guest"
          : sent ? "Check your email" : invitation ? `Join #${invitation.channel.name} as a guest`
          : loadFailure ? "Guest invitation unavailable" : "Guest invitation"}</h1>
        {verified ? <p>Choose a display name and password.</p> : sent ? <p>We’ll send a verification link to <strong>{invitation?.email}</strong>.</p>
          : invitation && <p>You’ve been invited as <strong>{invitation.email}</strong>. You can see messages and files shared in this channel after you join.</p>}
      </div>
      {loadFailure && <div className="members-list-error">
        <p className="form-error" role="alert">{loadFailure}</p>
        <button type="button" className="secondary" onClick={() => setAttempt((previous) => previous + 1)}>Try again</button>
      </div>}
      {!verified && !invitation && !loadFailure && <p role="status">Loading guest invitation…</p>}
      {invitation && !verified && !sent && <>
        {companySso && <CompanySsoAction intent="join" token={token} name={companySso.name} result={ssoResult}
          primary={!google && !emailVerification} disabled={pending || googlePending} onPendingChange={setSsoPending} />}
        {google && <GoogleAction intent="join" token={token} callbackError={googleError} alternate={Boolean(emailVerification)}
          disabled={pending || ssoPending} onPendingChange={setGooglePending} />}
        {!google && !companySso && !emailVerification &&
          <p className="input-hint">Ask the person who invited you how to verify your email.</p>}
      </>}
      {sent && <button type="button" className="secondary" onClick={() => setSent(false)}>Back to the invitation</button>}
      {(verified || emailVerification && !sent) && <form onSubmit={(event) => void submit(event)}>
        {verified && <>
          <label htmlFor={`${ids}-name`}>Display name</label>
          <input id={`${ids}-name`} name="name" autoComplete="name" maxLength={80} required readOnly={busy} />
          <label htmlFor={`${ids}-password`}>Password</label>
          <input id={`${ids}-password`} name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128}
            aria-describedby={`${ids}-password-hint`} required readOnly={busy} />
          <p className="input-hint sign-in-password-hint" id={`${ids}-password-hint`}>Use at least 12 characters.</p>
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{verified ? pending ? "Joining…" : "Join channel"
          : pending ? "Requesting link…" : "Send verification link"}</button>
      </form>}
      <a className="gate-link" href="/">Go to sign in</a>
    </div>
  </main>;
}
