import { sql, type Expression } from "kysely";

export const isDirectChannel = sql<boolean>`(channel.direct_user_low is not null or channel.direct_group_ids is not null)`;
export const isRoomChannel = sql<boolean>`not ${isDirectChannel}`;
export const conversationName = sql<string>`coalesce(direct_peer.name, direct_group.name, channel.name)`;

export function unreadConversation(userId: string) {
  return sql<boolean>`exists (
    select 1 from messages as unread
    left join read_positions as position on position.channel_id = unread.channel_id
      and position.user_id = ${userId}
      and position.topic_id = coalesce(unread.thread_id, unread.channel_id)
    where unread.channel_id = channel.id and unread.author_id is distinct from ${userId}
      and unread.deleted_at is null
      and unread.sequence > coalesce(position.through_sequence, 0)
  )`;
}

export function unreadRoom(userId: string | Expression<string>) {
  return sql<boolean>`channel.archived_at is null and exists (
    select 1 from messages as unread
    where unread.channel_id = channel.id and unread.thread_id is null
      and unread.sequence > coalesce((
        select position.through_sequence from read_positions as position
        where position.channel_id = channel.id and position.user_id = ${userId} and position.topic_id = channel.id
      ), 0)
      and unread.author_id is distinct from ${userId} and unread.deleted_at is null
  )`;
}
