import type { ChatThreadSummary } from "@eldstad/protocol";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { cursorOf, followedThreads, savedAuthor, selectMessages } from "./store-messages.js";

export async function threadSummaries(database: Database, channelId: string, userId: string,
  threadIds: string[]): Promise<Record<string, ChatThreadSummary>> {
  if (!threadIds.length) return {};

  const summaries: Record<string, ChatThreadSummary> = Object.fromEntries(threadIds.map((id) => [id, {
    replyCount: 0, unreadCount: 0, people: [], readThrough: 0, following: false,
  }]));
  const counts = await database.selectFrom("messages as root")
    .leftJoin("read_positions as position", (join) => join
      .onRef("position.channel_id", "=", "root.channel_id").onRef("position.topic_id", "=", "root.id").on("position.user_id", "=", userId))
    .leftJoin("messages as reply", (join) => join
      .onRef("reply.channel_id", "=", "root.channel_id").onRef("reply.thread_id", "=", "root.id").on("reply.deleted_at", "is", null))
    .where("root.channel_id", "=", channelId).where("root.id", "in", threadIds).where("root.thread_id", "is", null)
    .select(["root.id", "position.through_sequence", sql<number>`count(reply.id)::int`.as("reply_count"),
      sql<number>`count(*) filter (where reply.author_id is distinct from ${userId}
        and reply.sequence > coalesce(position.through_sequence, 0))::int`.as("unread_count")])
    .groupBy(["root.id", "position.through_sequence"]).execute();
  for (const row of counts) {
    Object.assign(summaries[row.id], {
      replyCount: row.reply_count, unreadCount: row.unread_count, readThrough: cursorOf(row.through_sequence ?? "0"),
    });
  }

  const followed = await followedThreads(database, userId).where("root.channel_id", "=", channelId)
    .where("root.id", "in", threadIds).select("root.id").execute();
  for (const { id } of followed) summaries[id].following = true;

  // Rank by the same actor identity and sequence used by the conversation preview.
  // Project only the three newest distinct authors per thread.
  const newestAuthorReplies = sql<string>`(
    with replies_by_author as (
      select reply.id, reply.thread_id, reply.sequence,
        row_number() over (
          partition by reply.thread_id, reply.author_id, reply.agent_id, reply.webhook_id,
            share.peer_id, share.peer_name, reply.federated_author_id
          order by reply.sequence desc
        ) as author_rank
      from messages as reply
      left join channel_shares as share on share.id = reply.channel_share_id
      where reply.channel_id = ${channelId} and reply.thread_id = any(${threadIds}::uuid[]) and reply.deleted_at is null
    ),
    ranked_people as (
      select id, row_number() over (partition by thread_id order by sequence desc) as thread_rank
      from replies_by_author where author_rank = 1
    )
    select id from ranked_people where thread_rank <= 3
  )`;
  const newest = await selectMessages(database).where("messages.channel_id", "=", channelId)
    .where("messages.id", "in", newestAuthorReplies).orderBy("messages.sequence", "desc").execute();
  for (const reply of newest) {
    if (!reply.thread_id) continue;
    const summary = summaries[reply.thread_id];
    summary.latest ??= reply.created_at.toISOString();
    summary.people.push({ ...savedAuthor(reply), ...(reply.is_guest && { guest: true }) });
  }
  return summaries;
}
