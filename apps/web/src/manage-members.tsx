import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { WorkspaceInvite, WorkspaceMember } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

type Directory = { members: WorkspaceMember[]; invites: WorkspaceInvite[] };
type Change =
  | { kind: "invite"; email: string }
  | { kind: "cancel"; invite: WorkspaceInvite }
  | { kind: "revoke"; member: WorkspaceMember };

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function ManageMembers({ workspaceName, onClose, onSessionExpired }: {
  workspaceName: string;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const changing = useRef(false);
  const emailField = useRef<HTMLInputElement>(null);
  const inviteField = useRef<HTMLInputElement>(null);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [data, setData] = useState<Directory>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [issued, setIssued] = useState<{ invite: WorkspaceInvite; url: string }>();
  const [notice, setNotice] = useState("");
  const [revokeTarget, setRevokeTarget] = useState<WorkspaceMember>();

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

  useEffect(() => {
    const controller = new AbortController();
    api.workspaceMembers(controller.signal).then((directory) => {
      if (!controller.signal.aborted) setData(directory);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setLoadError(messageForError(cause, "Could not load workspace members. Try again."));
    });
    return () => controller.abort();
  }, [loadAttempt, onSessionExpired]);

  useEffect(() => {
    if (revokeTarget) cancelButton.current?.focus();
  }, [revokeTarget]);

  function cancelRevoke() {
    setRevokeTarget(undefined);
    setError("");
    requestAnimationFrame(() => revokeButton.current?.focus());
  }

  async function changeAccess(change: Change) {
    const signal = lifetime.current?.signal;
    if (!signal || !data || changing.current) return;
    changing.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      switch (change.kind) {
        case "invite": {
          const invitation = await api.createWorkspaceInvite(change.email, signal);
          if (signal.aborted) return;
          setIssued(invitation);
          setData({ ...data, invites: [...data.invites.filter((invite) => invite.email !== invitation.invite.email), invitation.invite] });
          setEmail("");
          requestAnimationFrame(() => inviteField.current?.focus());
          break;
        }
        case "cancel":
          await api.cancelWorkspaceInvite(change.invite.id, signal);
          if (signal.aborted) return;
          setIssued((current) => current?.invite.id === change.invite.id ? undefined : current);
          setData({ ...data, invites: data.invites.filter((invite) => invite.id !== change.invite.id) });
          setNotice(`Invitation cancelled for ${change.invite.email}.`);
          emailField.current?.focus();
          break;
        case "revoke":
          await api.revokeWorkspaceMember(change.member.id, signal);
          if (signal.aborted) return;
          setData({ ...data, members: data.members.map((member) => member.id === change.member.id ? { ...member, revokedAt: new Date().toISOString() } : member) });
          setRevokeTarget(undefined);
          setNotice(`Access revoked for ${change.member.name}.`);
          emailField.current?.focus();
          break;
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update workspace access. Try again."));
    } finally {
      changing.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  function inviteMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (email.trim() && !revokeTarget) void changeAccess({ kind: "invite", email: email.trim() });
  }

  async function copyInvite(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      if (inviteField.current?.value === url) setNotice("Invite link copied.");
    } catch {
      if (inviteField.current?.value !== url) return;
      inviteField.current.focus();
      inviteField.current.select();
      setNotice("Copy the selected invite link.");
    }
  }

  return (
    <dialog className="members-dialog" aria-labelledby="members-title" ref={dialog} onCancel={(event) => {
      event.preventDefault();
      if (revokeTarget) {
        if (!pending) cancelRevoke();
      } else onClose();
    }} onKeyDown={(event) => event.stopPropagation()}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <div><h2 id="members-title">Workspace members</h2><p>{workspaceName}</p></div>
          <button type="button" className="icon-button" aria-label="Close members" onClick={onClose}>×</button>
        </header>
        {loadError ? (
          <div className="members-list-error">
            <p role="alert" className="form-error">{loadError}</p>
            <button type="button" className="secondary" onClick={() => {
              setLoadError("");
              setLoadAttempt((attempt) => attempt + 1);
            }}>Try again</button>
          </div>
        ) : data ? (
          <>
            <form className="members-form" onSubmit={inviteMember}>
              <label htmlFor="invite-email">Invite email</label>
              <div className="members-input-row">
                <input id="invite-email" ref={emailField} type="email" value={email} maxLength={254} required
                  onChange={(event) => setEmail(event.currentTarget.value)} />
                <button className="primary" disabled={pending || Boolean(revokeTarget) || !email.trim()}>Create invite</button>
              </div>
            </form>
            {!revokeTarget && error && <p role="alert" className="form-error">{error}</p>}
            {issued && <section className="members-issued" aria-label="New invitation">
              <p>Share this one-time link with <strong>{issued.invite.email}</strong>.</p>
              <label htmlFor="invite-link">Invite link</label>
              <div className="members-input-row">
                <input id="invite-link" ref={inviteField} readOnly value={issued.url} type="url" autoComplete="off" spellCheck={false} />
                <button type="button" className="secondary" onClick={() => void copyInvite(issued.url)}>Copy invite link</button>
              </div>
            </section>}
            {notice && <p className="members-notice" role="status">{notice}</p>}
            <section className="members-group" aria-labelledby="pending-invites-title">
              <h3 id="pending-invites-title">Pending invitations</h3>
              {data.invites.length > 0 ? <ul className="members-list">
                {data.invites.map((invite) => <li key={invite.id}>
                  <div className="members-row">
                    <div><strong>{invite.email}</strong><p>Expires <time dateTime={invite.expiresAt}>{DATE_FORMAT.format(new Date(invite.expiresAt))}</time></p></div>
                    <button type="button" className="secondary" aria-label={`Cancel invite for ${invite.email}`} disabled={pending || Boolean(revokeTarget)}
                      onClick={() => void changeAccess({ kind: "cancel", invite })}>Cancel invite</button>
                  </div>
                </li>)}
              </ul> : <p className="members-notice">No pending invitations.</p>}
            </section>
            <section className="members-group" aria-labelledby="active-members-title">
              <h3 id="active-members-title">Members</h3>
              <ul className="members-list">
                {data.members.map((member) => <li key={member.id}>
                  <div className="members-row">
                    <div><strong>{member.name}</strong><p>{member.email} · {member.revokedAt ? "Access revoked" : member.role === "owner" ? "Owner" : "Member"}</p></div>
                    {member.role === "member" && !member.revokedAt && <button type="button" className="secondary member-revoke"
                      aria-label={`Revoke access for ${member.name}`} disabled={pending || Boolean(revokeTarget)} onClick={(event) => {
                        revokeButton.current = event.currentTarget;
                        setRevokeTarget(member);
                        setError("");
                        setNotice("");
                      }}>Revoke access</button>}
                  </div>
                  {revokeTarget?.id === member.id && <div className="member-confirmation" role="group" aria-label={`Confirm revoking ${member.name}`}>
                    <p>Remove {member.name} from {workspaceName} and sign them out. Their past messages stay in chat.</p>
                    {error && <p className="form-error" role="alert">{error}</p>}
                    <div className="members-row-actions">
                      <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={cancelRevoke}>Cancel</button>
                      <button type="button" className="primary" disabled={pending} onClick={() => void changeAccess({ kind: "revoke", member })}>Revoke access</button>
                    </div>
                  </div>}
                </li>)}
              </ul>
            </section>
          </>
        ) : <p role="status">Loading workspace members…</p>}
      </div>
    </dialog>
  );
}
