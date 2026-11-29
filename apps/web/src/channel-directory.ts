import type { ChatChannel, ChatChannelDirectory, ChatChannelDirectoryState, ChatWorkspaceUpdate } from "@eldstad/protocol";

export function applyRoomUnread(directory: ChatChannelDirectory, rooms: NonNullable<ChatWorkspaceUpdate["rooms"]>) {
  const byId = new Map(rooms.map((room) => [room.id, room]));
  let changed = false;
  const channels = directory.channels.map((channel) => {
    const next = byId.get(channel.id);
    if (!next || next.cursor <= (channel.unreadCursor ?? -1)) return channel;
    changed = true;
    return { ...channel, unread: next.unread, unreadCursor: next.cursor };
  });
  return changed ? { ...directory, channels } : directory;
}

export function applyChannelDirectoryState(directory: ChatChannelDirectory, state: ChatChannelDirectoryState) {
  const rooms = new Map(state.rooms.map((room) => [room.id, room]));

  function updateRooms(channels: ChatChannel[], archived: boolean) {
    return channels.flatMap((channel) => {
      const room = rooms.get(channel.id);
      if (!room || room.archived !== archived) return [];
      if (room.unreadCursor !== undefined && room.unreadCursor < (channel.unreadCursor ?? -1)) return [channel];
      return [channel.unread === room.unread && channel.unreadCursor === room.unreadCursor ? channel : {
        ...channel, unread: room.unread, ...(room.unreadCursor !== undefined && { unreadCursor: room.unreadCursor }),
      }];
    });
  }

  const channels = updateRooms(directory.channels, false);
  const archivedChannels = updateRooms(directory.archivedChannels ?? [], true);
  const structureChanged = channels.length !== directory.channels.length
    || archivedChannels.length !== (directory.archivedChannels?.length ?? 0)
    || channels.length + archivedChannels.length !== rooms.size;

  // The server's new default may be absent from our cached room metadata.
  if (!channels.some(({ id }) => id === state.defaultChannelId)) return { directory: undefined, structureChanged: true };

  const activeKeys = new Set(channels.map(({ id }) => `channel:${id}`));
  return {
    directory: {
      ...directory,
      channels,
      ...(structureChanged && {
        channelGroups: directory.channelGroups.map((group) => ({
          ...group, channels: group.channels.filter((key) => !key.startsWith("channel:") || activeKeys.has(key)),
        })),
      }),
      archivedChannels: archivedChannels.length > 0 ? archivedChannels : undefined,
      defaultChannelId: state.defaultChannelId,
      directMessages: state.directMessages,
      profileVersion: state.profileVersion,
    },
    structureChanged,
  };
}
