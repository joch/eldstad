import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import type { CustomWorkspaceRole, WorkspaceMember } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import "./workspace-roles.css";

export type WorkspaceRoleCatalog = {
  roles?: CustomWorkspaceRole[];
  error: string;
  onRetry: () => void;
  onRoleSaved: (role: CustomWorkspaceRole) => void;
  onRoleRetired: (id: string) => void;
};

type RoleFields = Pick<CustomWorkspaceRole, "name" | "handle">;
type Editor = { kind: "create"; fields: RoleFields } | { kind: "edit"; id: string; fields: RoleFields }
  | { kind: "assign" | "retire"; id: string };
type RoleChange = { kind: "create"; fields: RoleFields } | { kind: "edit"; id: string; fields: RoleFields }
  | { kind: "retire"; id: string } | { kind: "assign"; id: string; memberId: string; assigned: boolean };

export type RoleAssignmentChoice = { id: string; name: string; detail?: string; assigned: boolean };

export function RoleAssignmentList({ label, options, pending, onChange }: {
  label: string;
  options: RoleAssignmentChoice[];
  pending: boolean;
  onChange: (id: string, assigned: boolean) => void;
}) {
  return <fieldset className="workspace-role-assignments" aria-busy={pending || undefined}>
    <legend>{label}</legend>
    <div className="workspace-role-choices">
      {options.map(({ id, name, detail, assigned }) => <label className="workspace-role-choice" key={id}>
        <input type="checkbox" checked={assigned} aria-disabled={pending || undefined}
          onChange={({ currentTarget }) => { if (!pending) onChange(id, currentTarget.checked); }} />
        <span>{name}{detail && <small>{detail}</small>}</span>
      </label>)}
    </div>
  </fieldset>;
}

export function WorkspaceRoles({ catalog, peopleRevision, onPendingChange, onSessionExpired }: {
  catalog: WorkspaceRoleCatalog;
  peopleRevision: number;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const { roles } = catalog;
  const id = useId();
  const request = useRef<AbortController>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const newRoleButton = useRef<HTMLButtonElement>(null);
  const editorPanel = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<Editor>();
  const [members, setMembers] = useState<WorkspaceMember[]>();
  const [peopleError, setPeopleError] = useState("");
  const [peopleAttempt, setPeopleAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const editingId = editor && "id" in editor ? editor.id : undefined;
  const editorKind = editor?.kind;

  useEffect(() => {
    const controller = new AbortController();
    api.workspaceMembers(controller.signal).then(({ members }) => {
      if (!controller.signal.aborted) {
        setMembers(members.filter(({ revokedAt }) => !revokedAt));
        setPeopleError("");
      }
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setPeopleError(messageForError(cause, "Could not load members. Try again."));
    });
    return () => controller.abort();
  }, [peopleRevision, peopleAttempt, onSessionExpired]);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (editorKind === "create" || editorKind === "edit") nameField.current?.focus();
    else if (editorKind) editorPanel.current?.focus();
  }, [editorKind, editingId]);

  function startEditor(next: Editor, trigger: HTMLButtonElement) {
    opener.current = trigger;
    setError("");
    setNotice("");
    setEditor(next);
  }

  function closeEditor(afterRetire = false) {
    setEditor(undefined);
    setError("");
    const button = afterRetire ? newRoleButton : opener;
    requestAnimationFrame(() => button.current?.focus());
  }

  function cancelWithEscape(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || !editor) return;
    event.stopPropagation();
    event.preventDefault();
    if (!request.current) closeEditor();
  }

  async function changeRole(change: RoleChange) {
    if (request.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setPending(true);
    onPendingChange(true);
    setError("");
    setNotice("");
    try {
      if (change.kind === "retire") {
        await api.retireWorkspaceRole(change.id, signal);
        if (signal.aborted) return;
        catalog.onRoleRetired(change.id);
        setNotice("Role retired.");
        closeEditor(true);
      } else {
        const { role } = change.kind === "create" ? await api.createWorkspaceRole(change.fields, signal)
          : change.kind === "edit" ? await api.updateWorkspaceRole(change.id, change.fields, signal)
            : await api.setWorkspaceRoleAssignment(change.id, change.memberId, change.assigned, signal);
        if (signal.aborted) return;
        catalog.onRoleSaved(role);
        if (change.kind === "assign") setNotice(`${role.name} members updated.`);
        else {
          setNotice(change.kind === "create" ? `${role.name} created.` : `${role.name} saved.`);
          closeEditor();
        }
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not update this role. Try again."));
    } finally {
      request.current = null;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  function renderFields(fieldsEditor: Extract<Editor, { fields: RoleFields }>) {
    const { fields, kind } = fieldsEditor;
    return <form className="channel-form workspace-role-editor" onSubmit={(event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const values = { name: fields.name.trim(), handle: fields.handle.trim() };
      if (values.name && values.handle) void changeRole({ ...fieldsEditor, fields: values });
    }}>
      <label htmlFor={`${id}-name`}>Role name</label>
      <input id={`${id}-name`} ref={nameField} value={fields.name} type="text" maxLength={80} required readOnly={pending}
        placeholder="Engineering" autoComplete="off" onChange={({ currentTarget }) => setEditor({ ...fieldsEditor, fields: { ...fields, name: currentTarget.value } })} />
      <label htmlFor={`${id}-handle`}>Mention handle</label>
      <input id={`${id}-handle`} value={fields.handle} type="text" maxLength={33} required readOnly={pending}
        placeholder="engineering" aria-describedby={`${id}-handle-hint`} autoCapitalize="none" autoComplete="off" spellCheck={false}
        onChange={({ currentTarget }) => setEditor({ ...fieldsEditor, fields: { ...fields, handle: currentTarget.value } })} />
      <p id={`${id}-handle-hint`} className="input-hint">Use letters, numbers, hyphens, or underscores, starting with a letter.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="members-row-actions">
        <button type="submit" className="primary" disabled={pending || !fields.name.trim() || !fields.handle.trim()}>
          {kind === "create" ? "Create role" : "Save role"}
        </button>
        <button type="button" className="secondary" disabled={pending} onClick={() => closeEditor()}>Cancel</button>
      </div>
    </form>;
  }

  if (catalog.error) return <div className="members-list-error">
    <p className="form-error" role="alert">{catalog.error}</p>
    <button type="button" className="secondary" onClick={catalog.onRetry}>Try again</button>
  </div>;
  if (!roles) return <p role="status">Loading roles…</p>;

  return <div className="workspace-role-settings settings-panel-stack" onKeyDown={cancelWithEscape}>
    <div className="members-row">
      <p className="input-hint">@Mention a role to notify its members who can read the conversation.</p>
      <button type="button" className="secondary" ref={newRoleButton} disabled={pending}
        onClick={({ currentTarget }) => startEditor({ kind: "create", fields: { name: "", handle: "" } }, currentTarget)}>New role</button>
    </div>
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {editor?.kind === "create" && renderFields(editor)}
    {!roles.length && !editor && <p className="members-notice">No custom roles yet.</p>}
    {roles.length > 0 && <ul className="members-list" aria-label="Custom roles">
      {roles.map((role) => <li key={role.id}>
        <div className="members-row">
          <div><strong>{role.name}</strong><p>@{role.handle} · {role.memberIds.length} {role.memberIds.length === 1 ? "member" : "members"}</p></div>
          <div className="members-row-actions">
            <button type="button" className="secondary" aria-label={`Edit ${role.name}`} disabled={pending}
              onClick={({ currentTarget }) => startEditor({ kind: "edit", id: role.id, fields: { name: role.name, handle: role.handle } }, currentTarget)}>Edit</button>
            <button type="button" className="secondary" aria-label={`Manage members of ${role.name}`} disabled={pending}
              onClick={({ currentTarget }) => startEditor({ kind: "assign", id: role.id }, currentTarget)}>Members</button>
            <button type="button" className="secondary member-revoke" aria-label={`Retire ${role.name}`} disabled={pending}
              onClick={({ currentTarget }) => startEditor({ kind: "retire", id: role.id }, currentTarget)}>Retire</button>
          </div>
        </div>
        {editor?.kind === "edit" && editingId === role.id && renderFields(editor)}
        {editorKind === "assign" && editingId === role.id && <div className="workspace-role-editor" ref={editorPanel}
          role="group" aria-label={`Members of ${role.name}`} tabIndex={-1}>
          {peopleError ? <div className="members-list-error">
            <p role="alert" className="form-error">{peopleError}</p>
            <button type="button" className="secondary" onClick={() => {
              setPeopleError("");
              setPeopleAttempt((attempt) => attempt + 1);
            }}>Try again</button>
          </div> : members ? <RoleAssignmentList label="Workspace members" pending={pending}
            options={members.map((member) => ({ id: member.id, name: member.name, detail: member.email, assigned: role.memberIds.includes(member.id) }))}
            onChange={(memberId, assigned) => void changeRole({ kind: "assign", id: role.id, memberId, assigned })} />
            : <p role="status">Loading members…</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="secondary" disabled={pending} onClick={() => closeEditor()}>Done</button>
        </div>}
        {editorKind === "retire" && editingId === role.id && <div className="member-confirmation" ref={editorPanel}
          role="group" aria-label={`Confirm retiring ${role.name}`} tabIndex={-1}>
          <p>Retire @{role.handle}? Existing messages keep their role mentions.</p>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="members-row-actions">
            <button type="button" className="secondary" disabled={pending} onClick={() => closeEditor()}>Cancel</button>
            <button type="button" className="primary" disabled={pending}
              onClick={() => void changeRole({ kind: "retire", id: role.id })}>Retire role</button>
          </div>
        </div>}
      </li>)}
    </ul>}
  </div>;
}
