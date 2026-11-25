import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatChannel, CustomWorkspaceRole, WorkspaceSettings as SettingsData, WorkspaceSummary } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { BrowserSession, CompanySsoResult } from "./api";
import { WorkspacePeople } from "./manage-members";
import { OptionPicker } from "./search-channel-picker";
import type { SettingsSection } from "./settings-dialog";
import { WorkspaceAiProviders } from "./workspace-ai-providers";
import { WorkspaceBuiltInAgent } from "./workspace-built-in-agent";
import { WorkspaceCompanySso } from "./workspace-company-sso";
import { WorkspaceRoles } from "./workspace-roles";
import type { WorkspaceRoleCatalog } from "./workspace-roles";

type SettingsCallbacks = {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
};
export type WorkspaceSection = "general" | "people" | "roles" | "signin" | "ai-providers" | "built-in-agent";
type GeneralFields = Pick<SettingsData, "defaultChannelId" | "channelCreationPolicy"> & { name: string };
const channelCreationOptions = [
  { id: "everyone", label: "Everyone" },
  { id: "admins", label: "Owners and admins" },
  { id: "owners", label: "Owners only" },
] as const;

function WorkspaceGeneral({ onChanged, onPendingChange, onSessionExpired }: SettingsCallbacks) {
  const id = useId();
  const request = useRef<AbortController>(null);
  const [settings, setSettings] = useState<SettingsData>();
  const [draft, setDraft] = useState<Partial<GeneralFields>>({});
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const name = draft.name ?? settings?.workspace.name ?? "";
  const selectedId = draft.defaultChannelId ?? settings?.defaultChannelId;
  const defaultChannelId = settings?.channels.find(({ id }) => id === selectedId)?.id ?? "";
  const savedChannelCreationPolicy = settings?.channelCreationPolicy ?? "owners";
  const channelCreationPolicy = draft.channelCreationPolicy ?? savedChannelCreationPolicy;
  const canSave = Boolean(name.trim() && defaultChannelId && settings
    && (name.trim() !== settings.workspace.name || defaultChannelId !== settings.defaultChannelId
      || channelCreationPolicy !== savedChannelCreationPolicy));

  useEffect(() => {
    const controller = new AbortController();
    api.workspaceSettings(controller.signal).then((data) => {
      if (!controller.signal.aborted) setSettings(data);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load workspace settings. Try again."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (!request.current) return;
    request.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  function edit(fields: Partial<GeneralFields>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError("");
    setSaved(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    onPendingChange(true);
    setError("");
    setSaved(false);
    try {
      const updated = await api.updateWorkspaceSettings({ name: name.trim(), defaultChannelId,
        channelCreationPolicy: channelCreationPolicy === savedChannelCreationPolicy ? undefined : channelCreationPolicy,
      }, controller.signal);
      if (controller.signal.aborted) return;
      setSettings(updated);
      setDraft({});
      setSaved(true);
      onChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save workspace settings. Try again."));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading workspace settings…</p>;

  return <form className="channel-form" onSubmit={save}>
    <label htmlFor={`${id}-name`}>Workspace name</label>
    <input id={`${id}-name`} type="text" maxLength={80} required value={name} readOnly={pending}
      onChange={(event) => edit({ name: event.currentTarget.value })} />
    <OptionPicker label="Default channel" descriptionId={`${id}-channel-hint`} disabled={pending} value={defaultChannelId} stacked
      options={settings.channels.map(({ id, name }) => ({ id, label: `#${name}` }))}
      onChange={(defaultChannelId) => edit({ defaultChannelId })} />
    <p id={`${id}-channel-hint`} className="input-hint">Members land here when they open the workspace without a conversation link.</p>
    <OptionPicker label="Who can create channels?" disabled={pending} value={channelCreationPolicy} stacked
      options={channelCreationOptions} onChange={(channelCreationPolicy) => edit({ channelCreationPolicy })} />
    {error && <p className="form-error" role="alert">{error}</p>}
    {saved && <p className="members-notice" role="status">Workspace settings saved.</p>}
    <button type="submit" className="primary" disabled={pending || !canSave}>{pending ? "Saving…" : "Save changes"}</button>
  </form>;
}

export function useWorkspaceSettings({ workspace, channels, active, companySsoResult, onSignInOptionsChanged, onChanged, onSessionExpired }: {
  workspace: WorkspaceSummary | undefined;
  channels: readonly ChatChannel[];
  active: WorkspaceSection | undefined;
  companySsoResult?: CompanySsoResult;
  onSignInOptionsChanged: (session: BrowserSession) => void;
  onChanged: () => void;
  onSessionExpired: () => void;
}) {
  const [visited, setVisited] = useState<ReadonlySet<WorkspaceSection>>(() => new Set());
  const [peopleRevision, setPeopleRevision] = useState(0);
  const [roles, setRoles] = useState<CustomWorkspaceRole[]>();
  const [rolesError, setRolesError] = useState("");
  const [rolesAttempt, setRolesAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const sections: SettingsSection<WorkspaceSection>[] = [];
  const needsRoles = workspace?.canManageMembers && (visited.has("people") || visited.has("roles") || active === "people" || active === "roles");

  useEffect(() => {
    if (active && !visited.has(active)) setVisited(new Set([...visited, active]));
  }, [active, visited]);

  useEffect(() => {
    if (!needsRoles) return;
    const controller = new AbortController();
    api.workspaceRoles(controller.signal).then(({ roles }) => {
      if (!controller.signal.aborted) setRoles(roles);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setRolesError(messageForError(cause, "Could not load workspace roles. Try again."));
    });
    return () => controller.abort();
  }, [needsRoles, rolesAttempt, onSessionExpired]);

  function reloadRoles() {
    setRoles(undefined);
    setRolesError("");
    setRolesAttempt((previous) => previous + 1);
  }

  const roleCatalog: WorkspaceRoleCatalog = {
    roles, error: rolesError, onRetry: reloadRoles,
    onRoleSaved: (role) => setRoles((previous = []) => [...previous.filter(({ id }) => id !== role.id), role]
      .sort((left, right) => left.name.localeCompare(right.name))),
    onRoleRetired: (retired) => setRoles((previous = []) => previous.filter(({ id }) => id !== retired)),
  };
  if (workspace?.canManageSettings) {
    sections.push({ id: "general", label: "General", icon: "settings",
      panel: (visited.has("general") || active === "general") && <WorkspaceGeneral
        onChanged={onChanged} onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    if (workspace.role === "owner") sections.push({ id: "signin", label: "Sign-in", icon: "lock",
      panel: (visited.has("signin") || active === "signin") && <WorkspaceCompanySso active={active === "signin"}
        result={companySsoResult} onPendingChange={setPending} onSessionExpired={onSessionExpired}
        onSignInOptionsChanged={onSignInOptionsChanged} /> });
  }
  if (workspace?.canManageMembers) {
    sections.push({ id: "ai-providers", label: "AI providers", icon: "link",
      panel: (visited.has("ai-providers") || active === "ai-providers") && <WorkspaceAiProviders
        onSessionExpired={onSessionExpired} /> });
    sections.push({ id: "built-in-agent", label: "Built-in agents", icon: "agent",
      panel: (visited.has("built-in-agent") || active === "built-in-agent") && <WorkspaceBuiltInAgent
        onChanged={onChanged} onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    sections.push({ id: "people", label: "People", icon: "people",
      panel: (visited.has("people") || active === "people") && <WorkspacePeople workspace={workspace} channels={channels}
        active={active === "people"} onChanged={onChanged}
        roleCatalog={roleCatalog} onMemberRevoked={() => { reloadRoles(); setPeopleRevision((previous) => previous + 1); }}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    sections.push({ id: "roles", label: "Roles", icon: "settings",
      panel: (visited.has("roles") || active === "roles") && <WorkspaceRoles catalog={roleCatalog} peopleRevision={peopleRevision}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }

  return { sections, pending };
}
