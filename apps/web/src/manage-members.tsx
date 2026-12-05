import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import type { ChatChannel, WorkspaceInvite, WorkspaceInviteEmailDelivery, WorkspaceInviteResponse, WorkspaceMember, WorkspaceRole, WorkspaceSummary } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { WorkspaceGuestAccess } from "./guest-invites";
import { OptionPicker } from "./search-channel-picker";
import { useTimeFormatters } from "./time-format";
import { WorkspaceInviteSettings } from "./workspace-joining";
import { RoleAssignmentList } from "./workspace-roles";
import type { WorkspaceRoleCatalog } from "./workspace-roles";

type Directory = { members: WorkspaceMember[]; invites: WorkspaceInvite[] };
type MemberChange =
  | { kind: "revoke"; member: WorkspaceMember }
  | { kind: "role"; member: WorkspaceMember; role: WorkspaceRole };
type Change =
  | { kind: "invite"; email: string; sendEmail: boolean }
  | { kind: "cancel"; invite: WorkspaceInvite }
  | { kind: "assignment"; member: WorkspaceMember; roleId: string; assigned: boolean }
  | MemberChange;

const inviteEmailStatus: Record<WorkspaceInviteEmailDelivery, string> = {
  sent: "Invitation email sent.",
  unavailable: "Email delivery is unavailable. You can still copy and share the invite link.",
  limited: "The invitation email limit has been reached. You can still copy and share the invite link.",
  failed: "Could not confirm email delivery. You can still copy and share the invite link.",
};

const roleLabels = { owner: "Owner", admin: "Admin", member: "Member" } as const;
const workspaceRoleOptions = (["owner", "admin", "member"] as const).map((id) => ({ id, label: roleLabels[id] }));
const roleDescriptions = {
  owner: "Owners can change workspace settings and assign workspace roles.",
  admin: "Admins can invite teammates and manage regular members.",
  member: "Members have standard workspace access.",
};

export function WorkspacePeople({ workspace, channels, active, roleCatalog, onChanged, onMemberRevoked, onPendingChange, onSessionExpired }: {
  workspace: WorkspaceSummary;
  channels: readonly ChatChannel[];
  active: boolean;
  roleCatalog: WorkspaceRoleCatalog;
  onChanged: () => void;
  onMemberRevoked: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const { dateTime } = useTimeFormatters();
  const id = useId();
  const lifetime = useRef<AbortController | null>(null);
  const changing = useRef(false);
  const joiningChanging = useRef(false);
  const guestsChanging = useRef(false);
  const emailTrigger = useRef<HTMLButtonElement>(null);
  const emailField = useRef<HTMLInputElement>(null);
  const inviteField = useRef<HTMLInputElement>(null);
  const actionTrigger = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const roleEditor = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Directory>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [email, setEmail] = useState("");
  const [editingInvite, setEditingInvite] = useState(false);
  const [inviteEmailAvailable, setInviteEmailAvailable] = useState(false);
  const [error, setError] = useState("");
  const [accessPending, setAccessPending] = useState(false);
  const [joiningPending, setJoiningPending] = useState(false);
  const [guestPending, setGuestPending] = useState(false);
  const [issued, setIssued] = useState<WorkspaceInviteResponse>();
  const [notice, setNotice] = useState("");
  const [confirmation, setConfirmation] = useState<MemberChange>();
  const [rolesFor, setRolesFor] = useState<string>();
  const isOwner = workspace.role === "owner";
  const pending = accessPending || joiningPending || guestPending;
  const activeOwnerCount = data?.members.filter(({ revokedAt, role }) => !revokedAt && role === "owner").length;

  const changeJoiningPending = useCallback((next: boolean) => {
    joiningChanging.current = next;
    setJoiningPending(next);
    onPendingChange(changing.current || guestsChanging.current || next);
  }, [onPendingChange]);

  const changeGuestPending = useCallback((next: boolean) => {
    guestsChanging.current = next;
    setGuestPending(next);
    onPendingChange(changing.current || joiningChanging.current || next);
  }, [onPendingChange]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      if (changing.current) onPendingChange(false);
    };
  }, [onPendingChange]);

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
    if (confirmation) cancelButton.current?.focus();
  }, [confirmation]);

  useEffect(() => {
    if (rolesFor) roleEditor.current?.focus();
  }, [rolesFor]);

  useEffect(() => {
    if (!editingInvite) return;
    emailField.current?.focus();
    const controller = new AbortController();
    api.workspaceInviteEmail(controller.signal).then(({ available }) => {
      if (!controller.signal.aborted) setInviteEmailAvailable(available);
    }).catch(() => {});
    return () => controller.abort();
  }, [editingInvite]);

  function showConfirmation(trigger: HTMLButtonElement, change: MemberChange) {
    actionTrigger.current = trigger;
    setConfirmation(change);
    setError("");
    setNotice("");
  }

  function cancelConfirmation() {
    setConfirmation(undefined);
    setError("");
    requestAnimationFrame(() => actionTrigger.current?.focus());
  }

  function closeRoleEditor() {
    setRolesFor(undefined);
    setError("");
    requestAnimationFrame(() => actionTrigger.current?.focus({ preventScroll: true }));
  }

  function closeInviteEditor() {
    setEditingInvite(false);
    setError("");
    emailTrigger.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || (!confirmation && !rolesFor && !editingInvite)) return;
    event.preventDefault();
    event.stopPropagation();
    if (pending) return;
    if (confirmation) cancelConfirmation();
    else if (rolesFor) closeRoleEditor();
    else closeInviteEditor();
  }

  async function changeAccess(change: Change) {
    const signal = lifetime.current?.signal;
    if (!signal || !data || changing.current || joiningChanging.current || guestsChanging.current) return;
    changing.current = true;
    setAccessPending(true);
    onPendingChange(true);
    setError("");
    setNotice("");
    try {
      switch (change.kind) {
        case "invite": {
          const invitation = await api.createWorkspaceInvite({ email: change.email, ...(change.sendEmail && { sendEmail: true }) }, signal);
          if (signal.aborted) return;
          setIssued(invitation);
          setData({ ...data, invites: [...data.invites.filter((invite) => invite.email !== invitation.invite.email), invitation.invite] });
          setEmail("");
          setEditingInvite(false);
          requestAnimationFrame(() => inviteField.current?.focus());
          break;
        }
        case "cancel":
          await api.cancelWorkspaceInvite(change.invite.id, signal);
          if (signal.aborted) return;
          setIssued((current) => current?.invite.id === change.invite.id ? undefined : current);
          setData({ ...data, invites: data.invites.filter((invite) => invite.id !== change.invite.id) });
          setNotice(`Invitation cancelled for ${change.invite.email}.`);
          requestAnimationFrame(() => emailTrigger.current?.focus());
          break;
        case "revoke":
          await api.revokeWorkspaceMember(change.member.id, signal);
          if (signal.aborted) return;
          setData({ ...data, members: data.members.map((member) => member.id === change.member.id ? { ...member, revokedAt: new Date().toISOString() } : member) });
          onMemberRevoked();
          setConfirmation(undefined);
          setNotice(`Access revoked for ${change.member.name}.`);
          requestAnimationFrame(() => emailTrigger.current?.focus());
          break;
        case "role": {
          const { member: updated } = await api.updateWorkspaceMemberRole(change.member.id, change.role, signal);
          if (signal.aborted) return;
          setData({ ...data, members: data.members.map((member) => member.id === updated.id ? updated : member) });
          setConfirmation(undefined);
          setNotice(`${updated.name} is now ${updated.role === "member" ? "a" : "an"} ${updated.role}.`);
          requestAnimationFrame(() => actionTrigger.current?.focus());
          break;
        }
        case "assignment": {
          const { role } = await api.setWorkspaceRoleAssignment(change.roleId, change.member.id, change.assigned, signal);
          if (signal.aborted) return;
          roleCatalog.onRoleSaved(role);
          setNotice(`Custom roles updated for ${change.member.name}.`);
          return;
        }
      }
      onChanged();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update workspace access. Try again."));
    } finally {
      changing.current = false;
      if (!signal.aborted) {
        setAccessPending(false);
        onPendingChange(joiningChanging.current || guestsChanging.current);
      }
    }
  }

  function inviteMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sendEmail = event.nativeEvent instanceof SubmitEvent && event.nativeEvent.submitter?.getAttribute("value") === "email";
    if (email.trim() && !confirmation) void changeAccess({ kind: "invite", email: email.trim(), sendEmail });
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
    <div className="workspace-people" onKeyDown={handleKeyDown}>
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
          <section className="members-group" aria-labelledby={`${id}-workspace-invites`}>
            <header className="people-section-header">
              <h3 id={`${id}-workspace-invites`}>Workspace invitations</h3>
              <button type="button" ref={emailTrigger} className="secondary" disabled={pending || Boolean(confirmation || rolesFor)}
                aria-expanded={editingInvite} aria-controls={editingInvite ? `${id}-invite-form` : undefined} onClick={() => {
                  if (editingInvite) closeInviteEditor();
                  else { setError(""); setInviteEmailAvailable(false); setEditingInvite(true); }
                }}>Invite someone</button>
            </header>
            {editingInvite && <form id={`${id}-invite-form`} className="members-form people-invite-editor" onSubmit={inviteMember}>
              <label htmlFor={`${id}-invite-email`}>Email address</label>
              <div className="members-input-row">
                <input id={`${id}-invite-email`} ref={emailField} type="email" value={email} maxLength={254} required
                  readOnly={pending} onChange={(event) => setEmail(event.currentTarget.value)} />
                <div className="workspace-invite-actions">
                  <button className="primary" disabled={pending || Boolean(confirmation || rolesFor) || !email.trim()}>Create invite link</button>
                  {inviteEmailAvailable && <button className="secondary" value="email"
                    disabled={pending || Boolean(confirmation || rolesFor) || !email.trim()}>Send invite email</button>}
                </div>
              </div>
            </form>}
            {!confirmation && !rolesFor && error && <p role="alert" className="form-error">{error}</p>}
            {issued && <section className="members-issued" aria-label="New invitation">
              <p>One-time invite link for <strong>{issued.invite.email}</strong>.</p>
              {issued.emailDelivery && <p role="status">{inviteEmailStatus[issued.emailDelivery]}</p>}
              <label htmlFor={`${id}-invite-link`}>Invite link</label>
              <div className="members-input-row">
                <input id={`${id}-invite-link`} ref={inviteField} readOnly value={issued.url} type="url" autoComplete="off" spellCheck={false} />
                <button type="button" className="secondary" onClick={() => void copyInvite(issued.url)}>Copy invite link</button>
              </div>
            </section>}
            {notice && <p className="members-notice" role="status">{notice}</p>}
            {data.invites.length > 0 ? <ul className="members-list" aria-label="Pending workspace invitations">
              {data.invites.map((invite) => <li key={invite.id}>
                <div className="members-row">
                  <div><strong>{invite.email}</strong><p>Expires <time dateTime={invite.expiresAt}>{dateTime.format(new Date(invite.expiresAt))}</time></p></div>
                  <button type="button" className="secondary" aria-label={`Cancel invite for ${invite.email}`} disabled={pending || Boolean(confirmation)}
                    onClick={() => void changeAccess({ kind: "cancel", invite })}>Cancel invite</button>
                </div>
              </li>)}
            </ul> : <p className="members-notice">No pending invitations.</p>}
          </section>
          <WorkspaceInviteSettings active={active} blocked={accessPending || guestPending || Boolean(confirmation || rolesFor)}
            onPendingChange={changeJoiningPending} onSessionExpired={onSessionExpired} />
          <WorkspaceGuestAccess channels={channels} active={active} pending={guestPending} paused={workspace.communityMode}
            blocked={accessPending || joiningPending || Boolean(confirmation || rolesFor)}
            onPendingChange={changeGuestPending} onSessionExpired={onSessionExpired} />
          <section className="members-group" aria-labelledby={`${id}-members`}>
            <header className="people-section-header"><h3 id={`${id}-members`}>Members</h3></header>
            {roleCatalog.error && <div className="members-list-error">
              <p role="alert" className="form-error">{roleCatalog.error}</p>
              <button type="button" className="secondary" disabled={pending} onClick={roleCatalog.onRetry}>Retry loading roles</button>
            </div>}
            <ul className="members-list">
              {data.members.map((member) => {
                const lastOwner = member.role === "owner" && activeOwnerCount === 1;
                const change = confirmation?.member.id === member.id ? confirmation : undefined;
                const editCustomRoles = !member.revokedAt && Boolean(roleCatalog.roles?.length);
                const editWorkspaceRole = isOwner && !member.revokedAt && !lastOwner;
                const revokeAccess = !member.revokedAt && member.role !== "owner" && (isOwner || member.role === "member");
                const assignments = roleCatalog.roles?.filter(({ memberIds }) => memberIds.includes(member.id)) ?? [];
                return <li key={member.id}>
                  <div className="members-row">
                    <div>
                      <strong>{member.name}</strong><p>{member.email} · {member.revokedAt ? "Access revoked" : roleLabels[member.role]}</p>
                      {isOwner && !member.revokedAt && lastOwner && <p>At least one workspace owner is required.</p>}
                      {assignments.length > 0 && <div className="workspace-role-badges" role="group" aria-label="Custom roles">
                        {assignments.map(({ id, name, handle }) => <span className="workspace-role-badge" key={id} title={`@${handle}`}>{name}</span>)}
                      </div>}
                    </div>
                    {(editCustomRoles || editWorkspaceRole || revokeAccess) && <div className="members-row-actions">
                      {editCustomRoles && <button type="button" className="secondary" disabled={pending || Boolean(confirmation)}
                        aria-expanded={rolesFor === member.id} aria-label={`Edit custom roles for ${member.name}`} onClick={({ currentTarget }) => {
                          if (rolesFor === member.id) closeRoleEditor();
                          else {
                            actionTrigger.current = currentTarget;
                            setRolesFor(member.id);
                            setError("");
                            setNotice("");
                          }
                        }}>Edit roles</button>}
                      {editWorkspaceRole && <div className="workspace-role-picker">
                        <OptionPicker hideLabel label={`Change workspace role for ${member.name}`} value={member.role}
                          options={workspaceRoleOptions} disabled={pending || Boolean(confirmation || rolesFor)}
                          onChange={(role, trigger) => showConfirmation(trigger, { kind: "role", member, role })} />
                      </div>}
                      {revokeAccess && <button type="button" className="secondary member-revoke" aria-label={`Revoke access for ${member.name}`}
                        disabled={pending || Boolean(confirmation || rolesFor)}
                        onClick={({ currentTarget }) => showConfirmation(currentTarget, { kind: "revoke", member })}>
                        Revoke access
                      </button>}
                    </div>}
                  </div>
                  {rolesFor === member.id && !member.revokedAt && <div ref={roleEditor} className="workspace-role-editor" tabIndex={-1}>
                    <RoleAssignmentList label={`Custom roles for ${member.name}`} pending={pending}
                      options={(roleCatalog.roles ?? []).map((role) => ({ id: role.id, name: role.name, detail: `@${role.handle}`,
                        assigned: role.memberIds.includes(member.id) }))}
                      onChange={(roleId, assigned) => void changeAccess({ kind: "assignment", member, roleId, assigned })} />
                    {error && <p className="form-error" role="alert">{error}</p>}
                    <button type="button" className="secondary" disabled={pending} onClick={closeRoleEditor}>Done</button>
                  </div>}
                  {change && <div className="member-confirmation" role="group"
                    aria-label={change.kind === "revoke" ? `Confirm revoking ${member.name}` : `Confirm role change for ${member.name}`}>
                    <p>{change.kind === "revoke" ? `Remove ${member.name} from ${workspace.name} and sign them out.`
                      : <>Change {member.name}’s workspace role to <strong>{roleLabels[change.role]}</strong>. {roleDescriptions[change.role]}</>}</p>
                    {error && <p className="form-error" role="alert">{error}</p>}
                    <div className="members-row-actions">
                      <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={cancelConfirmation}>Cancel</button>
                      <button type="button" className="primary" disabled={pending} onClick={() => void changeAccess(change)}>
                        {change.kind === "revoke" ? "Revoke access" : "Confirm role change"}
                      </button>
                    </div>
                  </div>}
                </li>;
              })}
            </ul>
          </section>
        </>
      ) : <p role="status">Loading workspace members…</p>}
    </div>
  );
}
