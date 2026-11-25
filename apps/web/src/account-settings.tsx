import { useLayoutEffect, useState } from "react";
import type { ChatChannel, ChatChannelDirectory, ChatPerson, ChatUser, FederationChannel } from "@eldstad/protocol";
import { ChannelSettings } from "./channel-management";
import { useProfileSettings } from "./profile-settings";
import type { ProfileSection } from "./profile-settings";
import { SettingsDialog } from "./settings-dialog";
import type { SettingsSection } from "./settings-dialog";
import { WorkspaceChannels } from "./workspace-channels";
import { useWorkspaceSettings } from "./workspace-settings";
import type { WorkspaceSection } from "./workspace-settings";

type AccountSection = ProfileSection | WorkspaceSection | "channels";
export type SettingsEntry = { section: AccountSection; channelId?: string };
type LifecycleAction = "archived" | "restored" | "deleted";

export function AccountSettings({ entry, user, directory, sharedChannels, refreshFailed, onRefresh, onClose,
  onSignedOut, onProfileUpdated, onWorkspaceChanged, onChannelSaved, onChannelLifecycle, onOwnershipTransferred,
}: {
  entry: SettingsEntry;
  user: ChatUser;
  directory: ChatChannelDirectory | undefined;
  sharedChannels: readonly FederationChannel[];
  refreshFailed: boolean;
  onRefresh: () => Promise<boolean>;
  onClose: () => void;
  onSignedOut: () => void;
  onProfileUpdated: (user: ChatUser) => void;
  onWorkspaceChanged: () => void;
  onChannelSaved: () => void;
  onChannelLifecycle: (channel: ChatChannel, action: LifecycleAction) => void;
  onOwnershipTransferred: (previous: ChatChannel, updated: ChatChannel, owner: ChatPerson) => void;
}) {
  const [section, setSection] = useState<AccountSection>(entry.section);
  const [channelId, setChannelId] = useState(entry.channelId);
  const [detailPending, setDetailPending] = useState(false);
  const [groupsPending, setGroupsPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [returnFocus, setReturnFocus] = useState<string>();
  const channel = directory?.channels.find(({ id }) => id === channelId)
    ?? directory?.archivedChannels?.find(({ id }) => id === channelId);
  const workspace = directory?.workspace;
  const active = section === "general" && !workspace?.canManageSettings
    || (section === "people" || section === "roles") && !workspace?.canManageMembers ? "channels" : section;
  const personalActive = active === "profile" || active === "appearance" || active === "notifications" || active === "agents";
  const profile = useProfileSettings({ user, channels: directory?.channels ?? [], archivedChannels: directory?.archivedChannels ?? [],
    active: personalActive ? active : undefined, onUpdated: onProfileUpdated, onSignedOut });
  const workspaceSettings = useWorkspaceSettings({ workspace,
    active: active === "general" || active === "people" || active === "roles" ? active : undefined,
    onChanged: onWorkspaceChanged, onSessionExpired: onSignedOut });
  const manageable = channel && (channel.canManageSettings || channel.canShare);
  const showingChannel = active === "channels" && manageable;

  useLayoutEffect(() => {
    if (!returnFocus) return;
    const row = returnFocus === "heading" ? null : document.getElementById(`workspace-channel-settings-${returnFocus}`);
    (row ?? document.getElementById("workspace-channels-heading"))?.focus({ preventScroll: true });
    setReturnFocus(undefined);
  }, [returnFocus]);

  function openChannel(id: string) {
    setNotice("");
    setChannelId(id);
  }

  function showChannels(restoreFocus = true) {
    setChannelId(undefined);
    if (restoreFocus) setReturnFocus(channelId ?? "heading");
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
          onRefresh={onRefresh} onSessionExpired={onSignedOut} onPendingChange={setGroupsPending} onOpenChannel={openChannel} />
      </> },
    ...workspaceSettings.sections.filter(({ id }) => id !== "general").map((item) => ({ ...item, group: "Workspace" })),
  ];

  return <SettingsDialog title="Settings" subtitle={workspace?.name} closeLabel="Close settings"
    sections={sections} active={active} pending={profile.pending || workspaceSettings.pending || groupsPending || detailPending}
    onClose={() => { if (profile.canClose()) onClose(); }}
    onSelect={(next) => { setSection(next); showChannels(false); }}
    footer={personalActive ? profile.footer : undefined}
    detail={showingChannel ? <ChannelSettings key={channel.id} channel={channel} isDefault={directory?.defaultChannelId === channel.id}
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
