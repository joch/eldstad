import { forumPostTagLimit, forumPostTitleMaxLength } from "@eldstad/protocol";
import { type NotNull, sql } from "kysely";
import type { Database } from "./database-schema.js";
import { RequestError } from "./request-error.js";
import { selectMessages } from "./store-messages.js";

export const forumPostPageSize = 30;

export type ForumPostFilters = { before?: string; emoji?: string; title?: string; tagId?: string };

export function normalizeForumPostTitle(input: string | undefined): string {
  const title = input?.trim();
  if (!title || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) || Array.from(title).length > forumPostTitleMaxLength) {
    throw new RequestError(400, "Enter a single-line post title.");
  }
  return title;
}

export function forumPostCursor(row: { pinned_at: Date | null; activity_sequence: string }): string {
  return row.pinned_at ? `p:${row.activity_sequence}` : row.activity_sequence;
}

export function selectForumPosts(database: Database, channelId: string, userId: string, { before, emoji, title, tagId }: ForumPostFilters) {
  const activitySequence = sql<string>`greatest(messages.sequence, replies.last_sequence)`;
  const pinned = sql<boolean>`messages.pinned_at is not null`;
  const beforePinned = before?.startsWith("p:") ?? false;
  const beforeSequence = beforePinned ? before?.slice(2) : before;
  return selectMessages(database)
    .where("messages.channel_id", "=", channelId)
    .where("messages.deleted_at", "is", null).where("messages.forum_title", "is not", null)
    .$if(title !== undefined, (query) => query.where(sql<boolean>`strpos(lower(messages.forum_title), lower(${title})) > 0`))
    .$if(tagId !== undefined, (query) => query.where((filter) => filter.exists(
      filter.selectFrom("message_forum_tags as tagged").select("tagged.message_id")
        .whereRef("tagged.channel_id", "=", "messages.channel_id").whereRef("tagged.message_id", "=", "messages.id")
        .where("tagged.tag_id", "=", tagId!),
    )))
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
    .$if(before !== undefined, (query) => query.where(sql<boolean>`
      (${pinned}, ${activitySequence}) < (${beforePinned}::boolean, ${beforeSequence}::bigint)
    `))
    .orderBy(pinned, "desc").orderBy(activitySequence, "desc").limit(forumPostPageSize + 1)
    .$narrowType<{ forum_title: NotNull }>();
}

export function selectForumTags(database: Database, channelId: string) {
  return database.selectFrom("forum_tags").select(["id", "name"]).where("channel_id", "=", channelId)
    .orderBy(sql`lower(name)`).orderBy("id");
}

export function tagsForPosts(database: Database, channelId: string, messageIds: string[]) {
  return database.selectFrom("message_forum_tags as tagged")
    .innerJoin("forum_tags as tag", (join) => join
      .onRef("tag.channel_id", "=", "tagged.channel_id").onRef("tag.id", "=", "tagged.tag_id"))
    .where("tagged.channel_id", "=", channelId).where("tagged.message_id", "in", messageIds)
    .select(["tagged.message_id", "tag.id", "tag.name"]).orderBy(sql`lower(tag.name)`).orderBy("tag.id").execute();
}

export function normalizeForumTagIds(input: string[] | undefined) {
  const ids = (input ?? []).map((id) => id.toLowerCase()).sort();
  if (new Set(ids).size !== ids.length || ids.length > forumPostTagLimit) {
    throw new RequestError(422, `Choose up to ${forumPostTagLimit} distinct tags.`);
  }
  return ids;
}

export async function resolveForumTags(database: Database, channelId: string, tagIds: string[]) {
  if (!tagIds.length) return [];
  const tags = await selectForumTags(database, channelId).where("id", "in", tagIds).execute();
  if (tags.length !== tagIds.length) throw new RequestError(422, "Choose tags from this forum.");
  return tags;
}

export async function assignForumTags(database: Database, channelId: string, messageId: string, tagIds: string[]) {
  if (tagIds.length) {
    await database.insertInto("message_forum_tags").values(tagIds.map((tag_id) => ({ channel_id: channelId, message_id: messageId, tag_id }))).execute();
  }
}
