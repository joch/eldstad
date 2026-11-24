import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, MouseEvent } from "react";
import type { WorkspaceInvite, WorkspaceMember, WorkspaceSummary } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { RoleAssignmentList } from "./workspace-roles";
import type { WorkspaceRoleCatalog } from "./workspace-roles";

type Directory = { members: WorkspaceMember[]; invites: WorkspaceInvite[] };
type MemberChange =
  | { kind: "revoke"; member: WorkspaceMember }
  | { kind: "role"; member: WorkspaceMember; role: "admin" | "member" };
type Change =
  | { kind: "invite"; email: string }
  | { kind: "cancel"; invite: WorkspaceInvite }
  | { kind: "assignment"; member: WorkspaceMember; roleId: string; assigned: boolean }
  | MemberChange;

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const roleLabels = { owner: "Owner", admin: "Admin", member: "Member" } as const;

export function WorkspacePeople({ workspace, roleCatalog, onChanged, onMemberRevoked, onPendingChange, onSessionExpired }: {
  workspace: WorkspaceSummary;
  roleCatalog: WorkspaceRoleCatalog;
  onChanged: () => void;
  onMemberRevoked: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const lifetime = useRef<AbortController | null>(null);
  const changing = useRef(false);
  const emailField = useRef<HTMLInputElement>(null);
  const inviteField = useRef<HTMLInputElement>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const roleEditor = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Directory>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [issued, setIssued] = useState<{ invite: WorkspaceInvite; url: string }>();
  const [notice, setNotice] = useState("");
  const [confirmation, setConfirmation] = useState<MemberChange>();
  const [rolesFor, setRolesFor] = useState<string>();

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

  function showConfirmation(event: MouseEvent<HTMLButtonElement>, change: MemberChange) {
    actionButton.current = event.currentTarget;
    setConfirmation(change);
    setError("");
    setNotice("");
  }

  function cancelConfirmation() {
    setConfirmation(undefined);
    setError("");
    requestAnimationFrame(() => actionButton.current?.focus());
  }

  function closeRoleEditor() {
    setRolesFor(undefined);
    setError("");
    requestAnimationFrame(() => actionButton.current?.focus({ preventScroll: true }));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || (!confirmation && !rolesFor)) return;
    event.preventDefault();
    event.stopPropagation();
    if (changing.current) return;
    if (confirmation) cancelConfirmation();
    else closeRoleEditor();
  }

  async function changeAccess(change: Change) {
    const signal = lifetime.current?.signal;
    if (!signal || !data || changing.current) return;
    changing.current = true;
    setPending(true);
    onPendingChange(true);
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
          onMemberRevoked();
          setConfirmation(undefined);
          setNotice(`Access revoked for ${change.member.name}.`);
          requestAnimationFrame(() => emailField.current?.focus());
          break;
        case "role": {
          const { member: updated } = await api.updateWorkspaceMemberRole(change.member.id, change.role, signal);
          if (signal.aborted) return;
          setData({ ...data, members: data.members.map((member) => member.id === updated.id ? updated : member) });
          setConfirmation(undefined);
          setNotice(change.role === "admin" ? `${updated.name} is now an admin.` : `${updated.name} is now a member.`);
          requestAnimationFrame(() => actionButton.current?.focus());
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
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  function inviteMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (email.trim() && !confirmation) void changeAccess({ kind: "invite", email: email.trim() });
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
          <form className="members-form" onSubmit={inviteMember}>
            <label htmlFor={`${id}-invite-email`}>Invite email</label>
            <div className="members-input-row">
              <input id={`${id}-invite-email`} ref={emailField} type="email" value={email} maxLength={254} required
                onChange={(event) => setEmail(event.currentTarget.value)} />
              <button className="primary" disabled={pending || Boolean(confirmation) || !email.trim()}>Create invite</button>
            </div>
          </form>
          {!confirmation && !rolesFor && error && <p role="alert" className="form-error">{error}</p>}
          {issued && <section className="members-issued" aria-label="New invitation">
            <p>Share this one-time link with <strong>{issued.invite.email}</strong>.</p>
            <label htmlFor={`${id}-invite-link`}>Invite link</label>
            <div className="members-input-row">
              <input id={`${id}-invite-link`} ref={inviteField} readOnly value={issued.url} type="url" autoComplete="off" spellCheck={false} />
              <button type="button" className="secondary" onClick={() => void copyInvite(issued.url)}>Copy invite link</button>
            </div>
          </section>}
          {notice && <p className="members-notice" role="status">{notice}</p>}
          <section className="members-group" aria-labelledby={`${id}-pending-invites`}>
            <h3 id={`${id}-pending-invites`}>Pending invitations</h3>
            {data.invites.length > 0 ? <ul className="members-list">
              {data.invites.map((invite) => <li key={invite.id}>
                <div className="members-row">
                  <div><strong>{invite.email}</strong><p>Expires <time dateTime={invite.expiresAt}>{DATE_FORMAT.format(new Date(invite.expiresAt))}</time></p></div>
                  <button type="button" className="secondary" aria-label={`Cancel invite for ${invite.email}`} disabled={pending || Boolean(confirmation)}
                    onClick={() => void changeAccess({ kind: "cancel", invite })}>Cancel invite</button>
                </div>
              </li>)}
            </ul> : <p className="members-notice">No pending invitations.</p>}
          </section>
          <section className="members-group" aria-labelledby={`${id}-members`}>
            <h3 id={`${id}-members`}>Members</h3>
            {roleCatalog.error && <div className="members-list-error">
              <p role="alert" className="form-error">{roleCatalog.error}</p>
              <button type="button" className="secondary" disabled={pending} onClick={roleCatalog.onRetry}>Retry loading roles</button>
            </div>}
            <ul className="members-list">
              {data.members.map((member) => {
                const owner = workspace.role === "owner";
                const manageable = !member.revokedAt && member.role !== "owner";
                const nextRole = member.role === "admin" ? "member" : "admin";
                const roleAction = nextRole === "admin" ? "Make admin" : "Remove admin";
                const change = confirmation?.member.id === member.id ? confirmation : undefined;
                const editCustomRoles = !member.revokedAt && Boolean(roleCatalog.roles?.length);
                const editAccess = manageable && (owner || member.role === "member");
                const assignments = roleCatalog.roles?.filter(({ memberIds }) => memberIds.includes(member.id)) ?? [];
                return <li key={member.id}>
                  <div className="members-row">
                    <div>
                      <strong>{member.name}</strong><p>{member.email} · {member.revokedAt ? "Access revoked" : roleLabels[member.role]}</p>
                      {assignments.length > 0 && <div className="workspace-role-badges" role="group" aria-label="Custom roles">
                        {assignments.map(({ id, name, handle }) => <span className="workspace-role-badge" key={id} title={`@${handle}`}>{name}</span>)}
                      </div>}
                    </div>
                    {(editCustomRoles || editAccess) && <div className="members-row-actions">
                      {editCustomRoles && <button type="button" className="secondary" disabled={pending || Boolean(confirmation)}
                        aria-expanded={rolesFor === member.id} aria-label={`Edit custom roles for ${member.name}`} onClick={({ currentTarget }) => {
                          if (rolesFor === member.id) closeRoleEditor();
                          else {
                            actionButton.current = currentTarget;
                            setRolesFor(member.id);
                            setError("");
                            setNotice("");
                          }
                        }}>Edit roles</button>}
                      {editAccess && owner && <button type="button" className="secondary member-role-action" disabled={pending || Boolean(confirmation || rolesFor)}
                        aria-label={nextRole === "admin" ? `Make ${member.name} an admin` : `Remove admin access for ${member.name}`}
                        onClick={(event) => showConfirmation(event, { kind: "role", member, role: nextRole })}>{roleAction}</button>}
                      {editAccess && <button type="button" className="secondary member-revoke" aria-label={`Revoke access for ${member.name}`}
                        disabled={pending || Boolean(confirmation || rolesFor)} onClick={(event) => showConfirmation(event, { kind: "revoke", member })}>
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
                      : change.role === "admin" ? `Allow ${member.name} to invite teammates and manage regular members.`
                        : `Change ${member.name} to a member and remove their workspace management permissions.`}</p>
                    {error && <p className="form-error" role="alert">{error}</p>}
                    <div className="members-row-actions">
                      <button type="button" className="secondary" ref={cancelButton} disabled={pending} onClick={cancelConfirmation}>Cancel</button>
                      <button type="button" className="primary" disabled={pending} onClick={() => void changeAccess(change)}>
                        {change.kind === "revoke" ? "Revoke access" : change.role === "admin" ? "Make admin" : "Remove admin"}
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
