import { type NotNull, sql } from "kysely";
import type { Database } from "./database-schema.js";
import { selectMessages } from "./store-messages.js";

export const forumPostPageSize = 30;

export function selectForumPosts(database: Database, channelId: string, userId: string, { before, emoji }: { before?: string; emoji?: string }) {
  const activitySequence = sql<string>`greatest(messages.sequence, replies.last_sequence)`;
  return selectMessages(database)
    .where("messages.channel_id", "=", channelId)
    .where("messages.deleted_at", "is", null).where("messages.forum_title", "is not", null)
    .$if(emoji !== undefined, (query) => query.where((filter) => filter.exists(
      filter.selectFrom("message_reactions as reaction").select("reaction.message_id")
        .whereRef("reaction.channel_id", "=", "messages.channel_id").whereRef("reaction.message_id", "=", "messages.id")
        .where("reaction.emoji", "=", emoji!),
    )))
    .leftJoin("read_positions as forum_read", (join) => join
      .onRef("forum_read.channel_id", "=", "messages.channel_id").onRef("forum_read.topic_id", "=", "messages.channel_id")
      .on("forum_read.user_id", "=", userId))
    .leftJoin("read_positions as thread_read", (join) => join
      .onRef("thread_read.channel_id", "=", "messages.channel_id").onRef("thread_read.topic_id", "=", "messages.id")
      .on("thread_read.user_id", "=", userId))
    .innerJoinLateral((query) => query.selectFrom("messages as reply")
      .whereRef("reply.channel_id", "=", "messages.channel_id").whereRef("reply.thread_id", "=", "messages.id")
      .where("reply.deleted_at", "is", null).select([
        sql<number>`count(*)::int`.as("reply_count"),
        sql<string | null>`max(reply.sequence)`.as("last_sequence"),
        sql<Date | null>`max(reply.created_at)`.as("last_at"),
        sql<boolean>`coalesce(bool_or(reply.sequence > coalesce(thread_read.through_sequence, 0)
          and reply.author_id is distinct from ${userId}), false)`.as("unread"),
      ]).as("replies"), (join) => join.onTrue())
    .select([
      "replies.reply_count", activitySequence.as("activity_sequence"),
      sql<Date>`greatest(messages.created_at, replies.last_at)`.as("activity_at"),
      sql<boolean>`replies.unread or (messages.author_id is distinct from ${userId}
        and messages.sequence > coalesce(forum_read.through_sequence, 0))`.as("unread"),
    ])
    .$if(before !== undefined, (query) => query.where(activitySequence, "<", before!))
    .orderBy(activitySequence, "desc").limit(forumPostPageSize + 1)
    .$narrowType<{ forum_title: NotNull }>();
}
