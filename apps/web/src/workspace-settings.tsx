import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatChannel, CustomWorkspaceRole, WorkspaceSettings as SettingsData, WorkspaceSummary } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { BrowserSession, CompanySsoResult } from "./api";
import { CommunityJoinSettings } from "./community-join-settings";
import { WorkspaceFederation } from "./federation-settings";
import { WorkspacePeople } from "./manage-members";
import { WorkspaceModeration } from "./moderation";
import { avatarTypes, AvatarPreparationError, prepareAvatar } from "./prepare-avatar";
import { OptionPicker } from "./search-channel-picker";
import type { SettingsSection } from "./settings-dialog";
import { WorkspaceAiProviders } from "./workspace-ai-providers";
import { WorkspaceBuiltInAgent } from "./workspace-built-in-agent";
import { WorkspaceCompanySso } from "./workspace-company-sso";
import { WorkspaceEmojiSettings } from "./workspace-emoji-settings";
import { WorkspaceLogo } from "./workspace-logo";
import { useWorkspacePushRelay, WorkspacePushRelayControls } from "./workspace-push-relay";
import { WorkspaceRoles } from "./workspace-roles";
import type { WorkspaceRoleCatalog } from "./workspace-roles";

type SettingsCallbacks = {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
};
export type WorkspaceSection = "general" | "people" | "moderation" | "roles" | "signin" | "community-join"
  | "ai-providers" | "built-in-agent" | "federation" | "custom-emoji" | "workspace-notifications";
type GeneralFields = Pick<SettingsData, "defaultChannelId" | "channelCreationPolicy"> & {
  name: string; communityMode: boolean; communityChannelAgentsEnabled: boolean;
};
type GeneralChange = "settings" | "upload-logo" | "remove-logo";
const channelCreationOptions = [
  { id: "everyone", label: "Everyone" },
  { id: "admins", label: "Owners and admins" },
  { id: "owners", label: "Owners only" },
] as const;

function WorkspaceGeneral({ onChanged, onPendingChange, onSessionExpired }: SettingsCallbacks) {
  const id = useId();
  const request = useRef<AbortController>(null);
  const logoInput = useRef<HTMLInputElement>(null);
  const logoButton = useRef<HTMLButtonElement>(null);
  const [settings, setSettings] = useState<SettingsData>();
  const [draft, setDraft] = useState<Partial<GeneralFields>>({});
  const [pending, setPending] = useState<GeneralChange>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [logoFeedback, setLogoFeedback] = useState<{ error: boolean; message: string }>();

  const name = draft.name ?? settings?.workspace.name ?? "";
  const selectedId = draft.defaultChannelId ?? settings?.defaultChannelId;
  const defaultChannelId = settings?.channels.find(({ id }) => id === selectedId)?.id ?? "";
  const savedChannelCreationPolicy = settings?.channelCreationPolicy ?? "owners";
  const channelCreationPolicy = draft.channelCreationPolicy ?? savedChannelCreationPolicy;
  const savedCommunityMode = Boolean(settings?.workspace.communityMode);
  const communityMode = draft.communityMode ?? savedCommunityMode;
  const savedCommunityChannelAgents = Boolean(settings?.workspace.communityChannelAgentsEnabled);
  const communityChannelAgentsEnabled = communityMode && (draft.communityChannelAgentsEnabled ?? savedCommunityChannelAgents);
  const canSave = Boolean(name.trim() && defaultChannelId && settings
    && (name.trim() !== settings.workspace.name || defaultChannelId !== settings.defaultChannelId
      || channelCreationPolicy !== savedChannelCreationPolicy || communityMode !== savedCommunityMode
      || communityChannelAgentsEnabled !== savedCommunityChannelAgents));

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

  async function applyChange(change: GeneralChange, update: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(change);
    onPendingChange(true);
    if (change === "settings") {
      setError("");
      setSaved(false);
    } else setLogoFeedback(undefined);
    try {
      await update(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (change === "settings") setError(messageForError(cause, "Could not save workspace settings. Try again."));
      else setLogoFeedback({ error: true, message: cause instanceof AvatarPreparationError ? cause.message
        : messageForError(cause, change === "upload-logo" ? "Could not upload the workspace logo. Try again."
          : "Could not remove the workspace logo. Try again.") });
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
        if (change !== "settings") requestAnimationFrame(() => logoButton.current?.focus({ preventScroll: true }));
      }
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    void applyChange("settings", async (signal) => {
      const updated = await api.updateWorkspaceSettings({ name: name.trim(), defaultChannelId,
        channelCreationPolicy: channelCreationPolicy === savedChannelCreationPolicy ? undefined : channelCreationPolicy,
        communityMode: communityMode === savedCommunityMode ? undefined : communityMode,
        communityChannelAgentsEnabled: communityChannelAgentsEnabled === savedCommunityChannelAgents ? undefined : communityChannelAgentsEnabled,
      }, signal);
      if (signal.aborted) return;
      setSettings(updated);
      setDraft({});
      setSaved(true);
      onChanged();
    });
  }

  function changeLogo(file?: File) {
    void applyChange(file ? "upload-logo" : "remove-logo", async (signal) => {
      const image = file && await prepareAvatar(file, signal, "contain");
      signal.throwIfAborted();
      const { logoId } = await (image ? api.uploadWorkspaceLogo(image, signal) : api.removeWorkspaceLogo(signal));
      if (signal.aborted) return;
      setSettings((current) => current && { ...current, workspace: { ...current.workspace, logoId: logoId ?? undefined } });
      setLogoFeedback({ error: false, message: logoId ? "Workspace logo updated." : "Workspace logo removed." });
      onChanged();
    });
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading workspace settings…</p>;

  const { logoId } = settings.workspace;
  const changing = Boolean(pending);
  return <div className="settings-panel-stack">
    <section className="workspace-logo-section" aria-labelledby={`${id}-logo`}>
      <div className="workspace-logo-preview"><WorkspaceLogo logoId={logoId} /></div>
      <div className="workspace-logo-controls">
        <h4 id={`${id}-logo`}>Workspace logo</h4>
        <p className="input-hint">PNG, JPEG, or WebP.</p>
        <input type="file" hidden ref={logoInput} accept={avatarTypes.join(",")} aria-label="Workspace logo file"
          disabled={changing} onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) changeLogo(file);
          }} />
        <div className="workspace-logo-buttons">
          <button type="button" className="secondary" ref={logoButton} disabled={changing}
            onClick={() => logoInput.current?.click()}>
            {pending === "upload-logo" ? "Uploading…" : logoId ? "Replace logo" : "Upload logo"}
          </button>
          {logoId && <button type="button" className="text-button" disabled={changing} onClick={() => changeLogo()}>
            {pending === "remove-logo" ? "Removing…" : "Remove logo"}
          </button>}
        </div>
        {logoFeedback && <p className={logoFeedback.error ? "form-error" : "members-notice"}
          role={logoFeedback.error ? "alert" : "status"}>{logoFeedback.message}</p>}
      </div>
    </section>
    <form className="channel-form" onSubmit={save}>
      <label htmlFor={`${id}-name`}>Workspace name</label>
      <input id={`${id}-name`} type="text" maxLength={80} required value={name} readOnly={changing}
        onChange={(event) => edit({ name: event.currentTarget.value })} />
      <fieldset className="workspace-settings-fields">
        <legend>Channel defaults</legend>
        <OptionPicker label="Default channel" descriptionId={`${id}-channel-hint`} disabled={changing} value={defaultChannelId} stacked
          options={settings.channels.map(({ id, name }) => ({ id, label: `#${name}` }))}
          onChange={(defaultChannelId) => edit({ defaultChannelId })} />
        <p id={`${id}-channel-hint`} className="input-hint">Members land here when they open the workspace without a conversation link.</p>
        <OptionPicker label="Who can create channels?" disabled={changing} value={channelCreationPolicy} stacked
          options={channelCreationOptions} onChange={(channelCreationPolicy) => edit({ channelCreationPolicy })} />
      </fieldset>
      {settings.workspace.role === "owner" && <fieldset className="workspace-settings-fields">
        <legend>Community</legend>
        <OptionPicker label="Community safeguards" disabled={changing} stacked
          value={communityMode ? "enabled" : "disabled"} options={[{ id: "disabled", label: "Off" }, { id: "enabled", label: "On" }]}
          descriptionId={`${id}-community-hint`} onChange={(value) => edit({ communityMode: value === "enabled" })} />
        <p id={`${id}-community-hint`} className="input-hint">
          Restricts channels, new direct messages, links, uploads, and mentions for members. Pauses guests, federation,
          incoming webhooks, and personal agents. Choose who can join under People &amp; access → Sign-in.
        </p>
        {communityMode && <>
          <OptionPicker label="Community channel agents" disabled={changing} stacked
            value={communityChannelAgentsEnabled ? "enabled" : "disabled"}
            options={[{ id: "disabled", label: "Off" }, { id: "enabled", label: "On" }]}
            descriptionId={`${id}-community-agents-hint`}
            onChange={(value) => edit({ communityChannelAgentsEnabled: value === "enabled" })} />
          <p id={`${id}-community-agents-hint`} className="input-hint">
            Staff can set up channel agents for announcements and support. Members can mention enabled agents in their assigned channels.
          </p>
        </>}
      </fieldset>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {saved && <p className="members-notice" role="status">Workspace settings saved.</p>}
      <button type="submit" className="primary" disabled={changing || !canSave}>
        {pending === "settings" ? "Saving…" : "Save changes"}
      </button>
    </form>
  </div>;
}

export function useWorkspaceSettings({ workspace, channels, active, companySsoResult, onSignInOptionsChanged, onChanged,
  onFederationChanged, onSessionExpired }: {
  workspace: WorkspaceSummary | undefined;
  channels: readonly ChatChannel[];
  active: WorkspaceSection | undefined;
  companySsoResult?: CompanySsoResult;
  onSignInOptionsChanged: (session: BrowserSession) => void;
  onChanged: () => void;
  onFederationChanged: () => void;
  onSessionExpired: () => void;
}) {
  const [visited, setVisited] = useState<ReadonlySet<WorkspaceSection>>(() => new Set());
  const [peopleRevision, setPeopleRevision] = useState(0);
  const [roles, setRoles] = useState<CustomWorkspaceRole[]>();
  const [rolesError, setRolesError] = useState("");
  const [rolesAttempt, setRolesAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const managesWorkspace = workspace?.role === "owner" && workspace.canManageSettings;
  const pushRelay = useWorkspacePushRelay(managesWorkspace, onSessionExpired);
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
    sections.push({ id: "general", label: "Workspace details", icon: "settings",
      panel: (visited.has("general") || active === "general") && <WorkspaceGeneral
        onChanged={onChanged} onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }
  if (managesWorkspace && pushRelay.status !== "unavailable"
    && (pushRelay.status || pushRelay.error || active === "workspace-notifications")) {
    sections.push({ id: "workspace-notifications", label: "Notifications", icon: "bell",
      panel: active === "workspace-notifications" && <WorkspacePushRelayControls relay={pushRelay} canDisconnect /> });
  }
  if (workspace?.canManageMembers) {
    sections.push({ id: "people", label: "People", icon: "people",
      panel: (visited.has("people") || active === "people") && <WorkspacePeople workspace={workspace} channels={channels}
        active={active === "people"} onChanged={onChanged}
        roleCatalog={roleCatalog} onMemberRevoked={() => { reloadRoles(); setPeopleRevision((previous) => previous + 1); }}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    sections.push({ id: "roles", label: "Roles", icon: "settings",
      panel: (visited.has("roles") || active === "roles") && <WorkspaceRoles catalog={roleCatalog} peopleRevision={peopleRevision}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }
  if (workspace?.canManageSettings && workspace.role === "owner") {
    sections.push({ id: "signin", label: "Sign-in", icon: "lock",
      panel: (visited.has("signin") || active === "signin") && <WorkspaceCompanySso active={active === "signin"}
        result={companySsoResult} onPendingChange={setPending} onSessionExpired={onSessionExpired}
        onSignInOptionsChanged={onSignInOptionsChanged} /> });
    sections.push({ id: "community-join", label: "Community join page", icon: "link",
      panel: (visited.has("community-join") || active === "community-join") && <CommunityJoinSettings
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }
  if (workspace?.canManageMembers) {
    const channelAgentsAvailable = !workspace.communityMode || workspace.communityChannelAgentsEnabled;
    sections.push({ id: "moderation", label: "Moderation", icon: "inbox", hideHeading: true,
      panel: active === "moderation" && <WorkspaceModeration onChanged={onChanged}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    sections.push({ id: "custom-emoji", label: "Custom emoji", icon: "smile",
      panel: active === "custom-emoji" && <WorkspaceEmojiSettings onChanged={onChanged}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    if (channelAgentsAvailable) sections.push({ id: "built-in-agent", label: "Channel agents", icon: "agent",
      panel: (visited.has("built-in-agent") || active === "built-in-agent") && <WorkspaceBuiltInAgent
        onChanged={onChanged} onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
    if (channelAgentsAvailable) sections.push({ id: "ai-providers", label: "AI providers", icon: "link",
      panel: (visited.has("ai-providers") || active === "ai-providers") && <WorkspaceAiProviders
        canSetPersonalAgentModel={workspace.role === "owner" && !workspace.communityMode} onChanged={onChanged} onPendingChange={setPending}
        onSessionExpired={onSessionExpired} /> });
    if (!workspace.communityMode) sections.push({ id: "federation", label: "Channel federation", icon: "link",
      panel: active === "federation" && <WorkspaceFederation active onChanged={onFederationChanged}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }

  return { sections, pending: pending || pushRelay.pending === "enroll" || pushRelay.pending === "disconnect" };
}
