import type { ReactNode, Ref } from "react";
import type { ChatChannel, ChatChannelDirectory, FederationChannel } from "@eldstad/protocol";
import type { SettingsEntry } from "./account-settings";
import { channelGroupKey, groupedChannelKeys } from "./channel-groups";
import { DraftMarker } from "./chat-composer";
import { ChatIcon } from "./chat-icons";
import { draftScope } from "./composer-draft-storage";
import { ChannelGroupRows } from "./sidebar-organization";

const unreadPreviewLimit = 3;

export function SidebarChannels({
  directory, channels, sharedChannels, canJoinShared, selectedLocalId, selectedSharedId, unreadChannel,
  draftConversations, collapsedGroups, activeChannel, joinButton, toggleGroup, unreadList,
  selectChannel, selectSharedChannel, openSettings, openJoin,
}: {
  directory?: ChatChannelDirectory;
  channels: ChatChannel[];
  sharedChannels: FederationChannel[];
  canJoinShared?: boolean;
  selectedLocalId?: string;
  selectedSharedId?: string;
  unreadChannel?: boolean;
  unreadList?: { expanded: boolean; toggle: () => void };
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
  const grouped = groupedChannelKeys(groups);
  const selectedGroupKey = selectedSharedId ? channelGroupKey("shared", selectedSharedId)
    : selectedLocalId ? channelGroupKey("channel", selectedLocalId) : undefined;
  const hasUnread = (channel: ChatChannel) => (channel.id === selectedLocalId ? unreadChannel : undefined) ?? channel.unread ?? false;

  function localRow(channel: ChatChannel, highlight = false) {
    const selected = !highlight && channel.id === selectedLocalId;
    const unread = hasUnread(channel);
    return <button type="button" className="channel-entry" key={channel.id} aria-current={selected ? "page" : undefined} data-conversation-id={channel.id}
      data-unread={unread || undefined}
      ref={selected ? activeChannel : undefined} onClick={() => selectChannel(channel.id)}>
      <span className="channel-entry-mark" title={channel.sharedWith ? `Shared with ${channel.sharedWith}` : channel.kind === "forum" ? "Forum" : undefined}>
        {channel.sharedWith ? <ChatIcon name="link" />
          : channel.visibility === "private" ? <ChatIcon name="lock" />
            : <ChatIcon name={channel.kind === "forum" ? "messages" : "conversation"} />}
      </span>
      {channel.kind === "forum" && <span className="sr-only">Forum </span>}
      <span className="channel-label" title={channel.name}>{channel.name}</span>
      {draftConversations.has(draftScope(channel.kind === "forum" ? "forum" : "local", channel.id)) && <DraftMarker />}
      {unread && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>}
    </button>;
  }

  function sharedRow(entry: FederationChannel) {
    const selected = entry.id === selectedSharedId;
    return <button type="button" className="channel-entry" key={entry.id} aria-current={selected ? "page" : undefined} data-conversation-id={entry.id}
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

  const unread = unreadList ? channels.filter(hasUnread) : [];
  const visibleUnread = unreadList?.expanded ? unread : unread.slice(0, unreadPreviewLimit);

  return <>
    {unread.length > 0 && <nav aria-label="Unread channels" className="channel-nav mobile-unread-channels">
      <div className="channel-nav-heading">
        <h2>Unread channels <span>{unread.length}</span></h2>
        {unreadList && unread.length > unreadPreviewLimit &&
          <button type="button" className="text-button unread-toggle" aria-expanded={unreadList.expanded}
            onClick={unreadList.toggle}>{unreadList.expanded ? "Show fewer" : "Show all"}</button>}
      </div>
      {visibleUnread.map((channel) => localRow(channel, true))}
    </nav>}
    <nav aria-label="Channels" className="channel-nav">
      <div className="channel-nav-heading">
        <h2>Channels</h2>
        <div className="channel-nav-actions">
          {directory
            && <button type="button" className="text-button add-channel" aria-label="Organize channels" title="Organize channels"
            aria-haspopup="dialog" onClick={(event) => openSettings({ section: "channels" }, event.currentTarget)}><ChatIcon name="settings" /></button>}
          {directory?.canCreateChannel && <button type="button" className="text-button add-channel" aria-label="Create channel"
            title="Create channel" aria-haspopup="dialog"
            onClick={(event) => openSettings({ section: "channels", channelView: { kind: "create" } }, event.currentTarget)}><ChatIcon name="plus" /></button>}
        </div>
      </div>
      {channels.filter(({ id }) => !grouped.has(channelGroupKey("channel", id))).map((channel) => localRow(channel))}
      <ChannelGroupRows groups={groups} rows={groupRows} collapsedGroups={collapsedGroups} selectedKey={selectedGroupKey}
        currentRef={activeChannel} onToggle={toggleGroup} />
    </nav>
    {(canJoinShared || ungroupedShared.length > 0) && <nav aria-label="Shared channels" className="channel-nav">
      <div className="channel-nav-heading">
        <h2>Shared channels</h2>
        {canJoinShared && <button type="button" className="text-button add-channel" aria-label="Join a shared channel"
          title="Join a shared channel" aria-haspopup="dialog" ref={joinButton} onClick={openJoin}><ChatIcon name="plus" /></button>}
      </div>
      {ungroupedShared.map(sharedRow)}
    </nav>}
  </>;
}
