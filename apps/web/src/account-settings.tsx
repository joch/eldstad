import { useLayoutEffect, useState } from "react";
import type { ChatChannel, ChatChannelDirectory, ChatPerson, ChatUser, FederationChannel } from "@eldstad/protocol";
import type { BrowserSession, CompanySsoResult } from "./api";
import { ChannelSettings, CreateChannel } from "./channel-management";
import { useProfileSettings } from "./profile-settings";
import type { ProfileSection } from "./profile-settings";
import { SafeLink } from "./safe-link";
import { SettingsDialog } from "./settings-dialog";
import type { SettingsSection } from "./settings-dialog";
import { WorkspaceChannels } from "./workspace-channels";
import { useWorkspaceSettings } from "./workspace-settings";
import type { WorkspaceSection } from "./workspace-settings";

type AccountSection = ProfileSection | WorkspaceSection | "channels" | "about";
type ChannelView = { kind: "details"; id: string } | { kind: "create" };
export type SettingsEntry = { section: AccountSection; channelView?: ChannelView };
type LifecycleAction = "archived" | "restored" | "deleted";

export function AccountSettings({ entry, user, directory, sharedChannels, googleSignIn, passkeySignIn, googleLinkError,
  demo, companySsoResult, onSignInOptionsChanged, refreshFailed, onRefresh, onClose,
  onSignedOut, onProfileUpdated, onWorkspaceChanged, onChannelCreated, onChannelSaved, onChannelLifecycle, onOwnershipTransferred,
}: {
  entry: SettingsEntry;
  user: ChatUser;
  directory: ChatChannelDirectory | undefined;
  sharedChannels: readonly FederationChannel[];
  googleSignIn: boolean;
  passkeySignIn: boolean;
  googleLinkError?: string;
  demo: boolean;
  companySsoResult?: CompanySsoResult;
  onSignInOptionsChanged: (session: BrowserSession) => void;
  refreshFailed: boolean;
  onRefresh: () => Promise<boolean>;
  onClose: () => void;
  onSignedOut: () => void;
  onProfileUpdated: (user: ChatUser) => void;
  onWorkspaceChanged: () => void;
  onChannelCreated: (channel: ChatChannel) => void;
  onChannelSaved: () => void;
  onChannelLifecycle: (channel: ChatChannel, action: LifecycleAction) => void;
  onOwnershipTransferred: (previous: ChatChannel, updated: ChatChannel, owner: ChatPerson) => void;
}) {
  const [section, setSection] = useState<AccountSection>(entry.section);
  const [channelView, setChannelView] = useState(entry.channelView);
  const [detailPending, setDetailPending] = useState(false);
  const [groupsPending, setGroupsPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [returnFocus, setReturnFocus] = useState<string>();
  const channelId = channelView?.kind === "details" ? channelView.id : undefined;
  const channel = directory?.channels.find(({ id }) => id === channelId)
    ?? directory?.archivedChannels?.find(({ id }) => id === channelId);
  const workspace = directory?.workspace;
  const active = (section === "general" || section === "signin") && !workspace?.canManageSettings
    || section === "signin" && workspace?.role !== "owner"
    || (section === "people" || section === "roles" || section === "built-in-agent" || section === "ai-providers")
      && !workspace?.canManageMembers ? "channels" : section;
  const personalActive = active === "profile" || active === "security" || active === "appearance" || active === "notifications" || active === "agents";
  const profile = useProfileSettings({ user, channels: directory?.channels ?? [], archivedChannels: directory?.archivedChannels ?? [],
    active: personalActive ? active : undefined, googleSignIn, passkeySignIn, googleLinkError, demo,
    companySsoResult: entry.section === "security" ? companySsoResult : undefined, onUpdated: onProfileUpdated, onSignedOut });
  const workspaceSettings = useWorkspaceSettings({ workspace, channels: directory?.channels ?? [], onSignInOptionsChanged,
    active: active === "channels" || active === "about" || personalActive ? undefined : active,
    companySsoResult: entry.section === "signin" ? companySsoResult : undefined,
    onChanged: onWorkspaceChanged, onSessionExpired: onSignedOut });
  const manageable = channel && (channel.canManageSettings || channel.canShare);
  const showingChannel = active === "channels" && manageable;
  const showingCreate = active === "channels" && channelView?.kind === "create" && directory?.canCreateChannel;

  useLayoutEffect(() => {
    if (!returnFocus) return;
    const target = returnFocus === "create" ? "workspace-new-channel"
      : returnFocus === "heading" ? "workspace-channels-heading" : `workspace-channel-settings-${returnFocus}`;
    (document.getElementById(target) ?? document.getElementById("workspace-channels-heading"))?.focus({ preventScroll: true });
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

  const sections: SettingsSection<AccountSection>[] = [
    ...profile.sections.map((item) => ({ ...item, group: "Personal" })),
    ...workspaceSettings.sections.filter(({ id }) => id === "general").map((item) => ({ ...item, group: "Workspace" })),
    { id: "channels", label: "Channels", icon: "settings", group: "Workspace",
      hideHeading: true,
      panel: <>
        {notice && <p className="members-notice" role="status">{notice}</p>}
        <WorkspaceChannels directory={directory} sharedChannels={sharedChannels} refreshFailed={refreshFailed}
          onRefresh={onRefresh} onSessionExpired={onSignedOut} onPendingChange={setGroupsPending} onOpenChannel={openChannel}
          onCreateChannel={() => { setNotice(""); setChannelView({ kind: "create" }); }} />
      </> },
    ...workspaceSettings.sections.filter(({ id }) => id !== "general").map((item) => ({ ...item, group: "Workspace" })),
    { id: "about", label: "About Eldstad", icon: "info", group: "Application",
      panel: <div className="settings-about settings-panel-stack">
        <p>Eldstad is self-hosted team chat for people and their agents. Teams can connect channels across independently hosted workspaces.</p>
        <p className="settings-about-license">Licensed under AGPL-3.0-only.</p>
        <SafeLink href="https://github.com/joch/eldstad" text="GitHub" />
      </div> },
  ];

  return <SettingsDialog title="Settings" subtitle={workspace?.name} closeLabel="Close settings"
    sections={sections} active={active} pending={profile.pending || workspaceSettings.pending || groupsPending || detailPending}
    onClose={() => { if (profile.canClose()) onClose(); }}
    onSelect={(next) => { setSection(next); showChannels(false); }}
    footer={personalActive ? profile.footer : undefined}
    detail={showingCreate ? <CreateChannel onBack={showChannels} onCreated={onChannelCreated}
      onPendingChange={setDetailPending} onSessionExpired={onSignedOut} />
      : showingChannel ? <ChannelSettings key={channel.id} channel={channel} isDefault={directory?.defaultChannelId === channel.id}
      onBack={showChannels} onSessionExpired={onSignedOut} onPendingChange={setDetailPending} onSaved={onChannelSaved}
      onLifecycleChanged={(action) => {
        finishChannelChange(action === "deleted" ? "Channel deleted." : action === "archived" ? "Channel archived." : "Channel restored.");
        onChannelLifecycle(channel, action);
      }}
      onOwnershipTransferred={(updated, owner) => {
        finishChannelChange(`${owner.name} now owns #${updated.name}.`);
        onOwnershipTransferred(channel, updated, owner);
      }} /> : undefined} />;
}
