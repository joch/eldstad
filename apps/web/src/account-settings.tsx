import { useEffect, useLayoutEffect, useState } from "react";
import type { ChatChannel, ChatChannelDirectory, ChatPerson, ChatUser, FederationChannel, ReleaseUpdateStatus } from "@eldstad/protocol";
import { api } from "./api";
import type { BrowserSession, CompanySsoResult } from "./api";
import { ChannelSettings, CreateChannel } from "./channel-management";
import { FederationInvitations } from "./federation-settings";
import { useProfileSettings } from "./profile-settings";
import type { ProfileSection } from "./profile-settings";
import { SafeLink } from "./safe-link";
import { SettingsDialog, SettingsSectionView } from "./settings-dialog";
import type { SettingsSection } from "./settings-dialog";
import { WorkspaceChannels } from "./workspace-channels";
import { useWorkspaceSettings } from "./workspace-settings";
import type { WorkspaceSection } from "./workspace-settings";

type AccountSection = ProfileSection | WorkspaceSection | "channels" | "invitations" | "about";
type WorkspaceGroup = "access" | "workspace-ai";
type SettingsPage = AccountSection | WorkspaceGroup;
type ChannelView = { kind: "details"; id: string } | { kind: "create" };
export type SettingsEntry = { section: AccountSection; channelView?: ChannelView; showDirectory?: boolean };
type LifecycleAction = "archived" | "restored" | "deleted";

export function AccountSettings({ entry, user, directory, sharedChannels, googleSignIn, passkeySignIn, googleLinkError,
  demo, signingOut, companySsoResult, onSignInOptionsChanged, refreshFailed, onRefresh, onClose,
  onSignedOut, onProfileUpdated, onWorkspaceChanged, onFederationChanged, onOpenArchivedChannel,
  onChannelCreated, onChannelSaved, onChannelLifecycle, onOwnershipTransferred,
}: {
  entry: SettingsEntry;
  user: ChatUser;
  directory: ChatChannelDirectory | undefined;
  sharedChannels: readonly FederationChannel[];
  googleSignIn: boolean;
  passkeySignIn: boolean;
  googleLinkError?: string;
  demo: boolean;
  signingOut: boolean;
  companySsoResult?: CompanySsoResult;
  onSignInOptionsChanged: (session: BrowserSession) => void;
  refreshFailed: boolean;
  onRefresh: () => Promise<boolean>;
  onClose: () => void;
  onSignedOut: () => void;
  onProfileUpdated: (user: ChatUser) => void;
  onWorkspaceChanged: () => void;
  onFederationChanged: () => void;
  onOpenArchivedChannel: (id: string) => void;
  onChannelCreated: (channel: ChatChannel) => void;
  onChannelSaved: () => void;
  onChannelLifecycle: (channel: ChatChannel, action: LifecycleAction) => void;
  onOwnershipTransferred: (previous: ChatChannel, updated: ChatChannel, owner: ChatPerson) => void;
}) {
  const [section, setSection] = useState<AccountSection>(entry.section);
  const [groupSelection, setGroupSelection] = useState<Partial<Record<WorkspaceGroup, WorkspaceSection>>>({});
  const [channelView, setChannelView] = useState(entry.channelView);
  const [detailPending, setDetailPending] = useState(false);
  const [groupsPending, setGroupsPending] = useState(false);
  const [invitationsPending, setInvitationsPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [returnFocus, setReturnFocus] = useState<string>();
  const channelId = channelView?.kind === "details" ? channelView.id : undefined;
  const channel = directory?.channels.find(({ id }) => id === channelId)
    ?? directory?.archivedChannels?.find(({ id }) => id === channelId);
  const workspace = directory?.workspace;
  const canViewInvitations = !demo && !user.guest && !workspace?.communityMode;
  const canManageAgents = !workspace?.communityMode || workspace.role !== "member";
  const requested = section === "invitations" && !canViewInvitations ? "profile"
    : section === "agents" && !canManageAgents ? "profile"
    : section;
  const personalActive = requested === "profile" || requested === "security" || requested === "appearance"
    || requested === "notifications" || requested === "agents";
  const profile = useProfileSettings({ user, channels: directory?.channels ?? [], archivedChannels: directory?.archivedChannels ?? [],
    active: personalActive ? requested : undefined, googleSignIn, passkeySignIn, googleLinkError, demo, signingOut,
    companySsoResult: entry.section === "security" ? companySsoResult : undefined, onUpdated: onProfileUpdated, onSignedOut });
  const workspaceSettings = useWorkspaceSettings({ workspace, channels: directory?.channels ?? [], onSignInOptionsChanged,
    active: requested === "channels" || requested === "about" || requested === "invitations" || personalActive ? undefined : requested,
    companySsoResult: entry.section === "signin" ? companySsoResult : undefined,
    onChanged: onWorkspaceChanged, onFederationChanged, onSessionExpired: onSignedOut });
  const access = workspaceSettings.sections.filter(({ id }) => id === "people" || id === "roles" || id === "signin" || id === "community-join");
  const workspaceAi = workspaceSettings.sections.filter(({ id }) => id === "built-in-agent" || id === "ai-providers");
  const active = personalActive || requested === "invitations" || requested === "about"
    || workspaceSettings.sections.some(({ id }) => id === requested) ? requested : "channels";
  const activePage = access.some(({ id }) => id === active) ? "access"
    : workspaceAi.some(({ id }) => id === active) ? "workspace-ai" : active;
  const showingChannel = active === "channels" && channel && workspace && (channel.canManageSettings || channel.canShare);
  const showingCreate = active === "channels" && channelView?.kind === "create" && directory?.canCreateChannel;

  useLayoutEffect(() => {
    if (!returnFocus) return;
    if (returnFocus === "federation") {
      document.querySelector<HTMLElement>(".settings-dialog .settings-layout > .settings-panel:not([hidden])")?.focus({ preventScroll: true });
    } else {
      const target = returnFocus === "create" ? "workspace-new-channel"
        : returnFocus === "heading" ? "workspace-channels-heading" : `workspace-channel-settings-${returnFocus}`;
      (document.getElementById(target) ?? document.getElementById("workspace-channels-heading"))?.focus({ preventScroll: true });
    }
    setReturnFocus(undefined);
  }, [returnFocus]);

  function openChannel(id: string) {
    setNotice("");
    setChannelView({ kind: "details", id });
  }

  function showChannels(restoreFocus = true) {
    setChannelView(undefined);
    if (restoreFocus) setReturnFocus(channelView?.kind === "create" ? "create" : channelId ?? "heading");
  }

  function finishChannelChange(message: string) {
    setNotice(message);
    showChannels(false);
    setReturnFocus("heading");
  }

  const pending = profile.pending || workspaceSettings.pending || groupsPending || detailPending || invitationsPending;

  function workspaceGroupSection(group: WorkspaceGroup, children: SettingsSection<WorkspaceSection>[]) {
    const remembered = groupSelection[group] ?? entry.section;
    return children.find(({ id }) => id === active)?.id ?? children.find(({ id }) => id === remembered)?.id ?? children[0]?.id;
  }

  function workspaceGroup(id: WorkspaceGroup, label: string, icon: SettingsSection<SettingsPage>["icon"],
    children: SettingsSection<WorkspaceSection>[]): SettingsSection<SettingsPage>[] {
    const selected = workspaceGroupSection(id, children);
    if (!selected) return [];
    return [{ id, label, icon, group: "Workspace", panel: <SettingsSectionView title={label}
      sections={children} pending={pending} active={selected} onSelect={(next) => {
        setGroupSelection((previous) => ({ ...previous, [id]: next }));
        setSection(next);
      }} /> }];
  }

  const sections: SettingsSection<SettingsPage>[] = [
    ...profile.sections.filter(({ id }) => id !== "agents" || canManageAgents).map((item) => ({ ...item, group: "Personal" })),
    ...(canViewInvitations ? [{ id: "invitations", label: "Channel invitations", icon: "inbox", group: "Personal",
      panel: active === "invitations" && <FederationInvitations active onChanged={onFederationChanged}
        onPendingChange={setInvitationsPending} onSessionExpired={onSignedOut} /> } satisfies SettingsSection<SettingsPage>] : []),
    ...workspaceSettings.sections.filter(({ id }) => id === "general" || id === "workspace-notifications")
      .map((item) => ({ ...item, group: "Workspace" })),
    { id: "channels", label: "Channels", icon: "settings", group: "Workspace",
      hideHeading: true,
      panel: <>
        {notice && <p className="members-notice" role="status">{notice}</p>}
        <WorkspaceChannels directory={directory} sharedChannels={sharedChannels} refreshFailed={refreshFailed}
          onRefresh={onRefresh} onSessionExpired={onSignedOut} onPendingChange={setGroupsPending} onOpenChannel={openChannel}
          onOpenArchivedChannel={onOpenArchivedChannel}
          onCreateChannel={() => { setNotice(""); setChannelView({ kind: "create" }); }} />
      </> },
    ...workspaceGroup("access", "People & access", "people", access),
    ...workspaceSettings.sections.filter(({ id }) => id === "moderation" || id === "custom-emoji")
      .map((item) => ({ ...item, group: "Workspace" })),
    ...workspaceGroup("workspace-ai", "AI & agents", "agent", workspaceAi),
    ...workspaceSettings.sections.filter(({ id }) => id === "federation").map((item) => ({ ...item, group: "Workspace" })),
    { id: "about", label: "About Eldstad", icon: "info", group: "Application",
      panel: active === "about" ? <AboutEldstad /> : null },
  ];

  return <SettingsDialog title="Settings" subtitle={workspace?.name} closeLabel="Close settings"
    sections={sections} active={activePage} pending={pending} startInDirectory={entry.showDirectory}
    onClose={() => { if (profile.canClose()) onClose(); }}
    onSelect={(next) => {
      if (next !== activePage) {
        const destination = next === "access" ? workspaceGroupSection(next, access)
          : next === "workspace-ai" ? workspaceGroupSection(next, workspaceAi) : next;
        if (destination) setSection(destination);
      }
      showChannels(false);
    }}
    detail={showingCreate ? { label: "New channel", content: <CreateChannel channelGroups={directory.channelGroups}
      onBack={showChannels} onCreated={onChannelCreated} onPendingChange={setDetailPending} onSessionExpired={onSignedOut} /> }
      : showingChannel ? { label: `Settings for #${channel.name}`, content: <ChannelSettings key={channel.id} channel={channel}
      workspaceRole={workspace.role} communityMode={workspace.communityMode}
      canManageFederation={workspace.canManageMembers} isDefault={directory?.defaultChannelId === channel.id}
      onBack={showChannels} onSessionExpired={onSignedOut} onPendingChange={setDetailPending} onSaved={onChannelSaved}
      onSharingChanged={onFederationChanged} onOpenFederation={() => {
        showChannels(false);
        setSection("federation");
        setReturnFocus("federation");
      }}
      onLifecycleChanged={(action) => {
        finishChannelChange(action === "deleted" ? "Channel deleted." : action === "archived" ? "Channel archived." : "Channel restored.");
        onChannelLifecycle(channel, action);
      }}
      onOwnershipTransferred={(updated, owner) => {
        finishChannelChange(`${owner.name} now owns #${updated.name}.`);
        onOwnershipTransferred(channel, updated, owner);
      }} /> } : undefined} />;
}

function AboutEldstad() {
  const [release, setRelease] = useState<ReleaseUpdateStatus>();

  useEffect(() => {
    const request = new AbortController();
    void api.releaseUpdate(request.signal).then((result) => {
      if (!request.signal.aborted) setRelease(result);
    }).catch(() => {
      if (!request.signal.aborted) setRelease({ currentVersion: null, latestVersion: null, status: "unavailable" });
    });
    return () => request.abort();
  }, []);

  const update = release?.status === "available" ? release.latestVersion : null;
  return <div className="settings-about settings-panel-stack">
    <p>Eldstad is self-hosted team chat for people and their agents. Teams can connect channels across independently hosted workspaces.</p>
    <div className="settings-about-release" role="status">
      {release?.currentVersion && <p>Version {release.currentVersion}</p>}
      {!release && <p>Checking for updates…</p>}
      {update && <p><strong>Update available</strong> · {update}</p>}
      {release?.status === "unavailable" && <p>Could not check for updates.</p>}
      {release?.status === "unversioned" && <p>Build version unavailable.</p>}
    </div>
    {update && <SafeLink href="https://github.com/users/joch/packages/container/package/eldstad" text="View container releases" />}
    <p className="settings-about-license">Licensed under <SafeLink href="https://www.elastic.co/licensing/elastic-license/" text="Elastic License 2.0" />.</p>
    <SafeLink href="https://github.com/joch/eldstad" text="GitHub" />
    <a className="jc-project" href="https://johnny.chadda.se/" target="_blank" rel="noopener noreferrer" aria-label="A Johnny Chadda project">
      <span>A</span>
      <svg viewBox="0 0 336 336" fill="currentColor" aria-hidden="true" focusable="false" width="22" height="22">
        <path d="M116 42 187 20 177 64 110 87Z" />
        <path d="M74 118 178 80 173 224 80 323 26 285 27 228 79 198 75 250 125 213 125 145 64 177Z" />
        <path d="M186 126 258 93 314 140 247 190 254 150 204 176 201 218 242 237 309 204 305 264 220 303 150 261 183 225Z" />
      </svg>
      <span>project</span>
    </a>
  </div>;
}
