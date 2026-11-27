import type { ReactNode, Ref } from "react";
import type { ChatChannel, ChatChannelDirectory, FederationChannel } from "@eldstad/protocol";
import type { SettingsEntry } from "./account-settings";
import { channelGroupKey, groupedChannelKeys } from "./channel-groups";
import { DraftMarker } from "./chat-composer";
import { ChatIcon } from "./chat-icons";
import { draftScope } from "./composer-draft-storage";
import { ChannelGroupRows } from "./sidebar-organization";

export function SidebarChannels({
  directory, channels, sharedChannels, canJoinShared, selectedLocalId, selectedSharedId, unreadChannel,
  draftConversations, collapsedGroups, activeChannel, joinButton, toggleGroup,
  selectChannel, selectSharedChannel, openSettings, openJoin,
}: {
  directory?: ChatChannelDirectory;
  channels: ChatChannel[];
  sharedChannels: FederationChannel[];
  canJoinShared?: boolean;
  selectedLocalId?: string;
  selectedSharedId?: string;
  unreadChannel?: boolean;
  draftConversations: ReadonlySet<string>;
  collapsedGroups: ReadonlySet<string>;
  activeChannel: Ref<HTMLButtonElement>;
  joinButton: Ref<HTMLButtonElement>;
  toggleGroup: (id: string) => void;
  selectChannel: (id: string) => void;
  selectSharedChannel: (id: string) => void;
  openSettings: (entry: SettingsEntry, opener: HTMLElement) => void;
  openJoin: () => void;
}) {
  const groups = directory?.channelGroups ?? [];
  const archivedChannels = directory?.archivedChannels ?? [];
  const grouped = groupedChannelKeys(groups);
  const selectedGroupKey = selectedSharedId ? channelGroupKey("shared", selectedSharedId)
    : selectedLocalId ? channelGroupKey("channel", selectedLocalId) : undefined;
  const hasUnread = (channel: ChatChannel) => (channel.id === selectedLocalId ? unreadChannel : undefined) ?? channel.unread ?? false;

  function localRow(channel: ChatChannel) {
    const selected = channel.id === selectedLocalId;
    const unread = hasUnread(channel);
    return <button type="button" className="channel-entry" key={channel.id} aria-current={selected ? "page" : undefined}
      data-unread={unread || undefined}
      ref={selected ? activeChannel : undefined} onClick={() => selectChannel(channel.id)}>
      <span className="channel-entry-mark" title={channel.sharedWith ? `Shared with ${channel.sharedWith}` : undefined}>
        {channel.sharedWith ? <ChatIcon name="link" />
          : channel.visibility === "private" ? <span aria-hidden="true" className="private-lock" /> : <span aria-hidden="true" className="hash">#</span>}
      </span>
      <span className="channel-label" title={channel.name}>{channel.name}</span>
      {draftConversations.has(draftScope("local", channel.id)) && <DraftMarker />}
      {unread && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>}
    </button>;
  }

  function sharedRow(entry: FederationChannel) {
    const selected = entry.id === selectedSharedId;
    return <button type="button" className="channel-entry" key={entry.id} aria-current={selected ? "page" : undefined}
      ref={selected ? activeChannel : undefined} onClick={() => selectSharedChannel(entry.id)}>
      <span className="channel-entry-mark" title={`Shared from ${entry.workspaceName}`}><ChatIcon name="link" /></span>
      <span className="shared-channel-name">
        <span className="channel-label" title={entry.name}>{entry.name}</span>
        <small className="channel-label" title={entry.workspaceName}>{entry.workspaceName}</small>
      </span>
      {draftConversations.has(draftScope("shared", entry.id)) && <DraftMarker />}
    </button>;
  }

  const groupRows = new Map<string, { content: ReactNode; unread?: boolean }>([
    ...channels.filter(({ id }) => grouped.has(channelGroupKey("channel", id)))
      .map((entry) => [channelGroupKey("channel", entry.id), { content: localRow(entry), unread: hasUnread(entry) }] as const),
    ...sharedChannels.filter(({ id }) => grouped.has(channelGroupKey("shared", id)))
      .map((entry) => [channelGroupKey("shared", entry.id), { content: sharedRow(entry) }] as const),
  ]);
  const ungroupedShared = sharedChannels.filter(({ id }) => !grouped.has(channelGroupKey("shared", id)));

  return <>
    <nav aria-label="Channels" className="channel-nav">
      <div className="channel-nav-heading">
        <h2>Channels</h2>
        <div className="channel-nav-actions">
          {directory
            && <button type="button" className="text-button add-channel" aria-label="Organize channels" title="Organize channels"
            aria-haspopup="dialog" onClick={(event) => openSettings({ section: "channels" }, event.currentTarget)}><ChatIcon name="settings" /></button>}
          {directory?.canCreateChannel && <button type="button" className="text-button add-channel" aria-label="Create channel"
            aria-haspopup="dialog" onClick={(event) => openSettings({ section: "channels", channelView: { kind: "create" } }, event.currentTarget)}>+</button>}
        </div>
      </div>
      <ChannelGroupRows groups={groups} rows={groupRows} collapsedGroups={collapsedGroups} selectedKey={selectedGroupKey}
        currentRef={activeChannel} onToggle={toggleGroup} />
      {channels.filter(({ id }) => !grouped.has(channelGroupKey("channel", id))).map(localRow)}
      {archivedChannels.length > 0 && <details className="archived-channel-list" open={archivedChannels.some(({ id }) => id === selectedLocalId)}>
        <summary>Archived channels</summary>
        {archivedChannels.map(localRow)}
      </details>}
    </nav>
    {(canJoinShared || ungroupedShared.length > 0) && <nav aria-label="Shared channels" className="channel-nav">
      <div className="channel-nav-heading">
        <h2>Shared channels</h2>
        {canJoinShared && <button type="button" className="text-button add-channel" aria-label="Join a shared channel"
          title="Join a shared channel" aria-haspopup="dialog" ref={joinButton} onClick={openJoin}>+</button>}
      </div>
      {ungroupedShared.map(sharedRow)}
    </nav>}
  </>;
}
