import { createHash } from "node:crypto";
import type { ChatThreadSummary } from "@eldstad/protocol";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { cursorOf, followedThreads, savedAuthor, selectMessages } from "./store-messages.js";

type ReplyVersion = { id: string; reply_count: number; latest_sequence: string | null; has_federated_replies: boolean | null };
type PublicSummary = Pick<ChatThreadSummary, "replyCount" | "people" | "latest">;
type ViewerSummary = { user_id: string; thread_id: string; read_through: string; unread_after: number | null; own_unread: number; following: boolean };
const maxCachedPreviewVersions = 2048;

async function rankReplyIds(database: Database, channelId: string, threadIds: string[]) {
  // Choose the most recent reply from each distinct actor, then the latest three actors per thread.
  const { rows } = await sql<{ id: string; thread_id: string }>`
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
      select id, thread_id, row_number() over (partition by thread_id order by sequence desc) as thread_rank
      from replies_by_author where author_rank = 1
    )
    select id, thread_id from ranked_people where thread_rank <= 3
  `.execute(database);
  const byThread = new Map<string, string[]>();
  for (const reply of rows) {
    const ids = byThread.get(reply.thread_id);
    if (ids) ids.push(reply.id);
    else byThread.set(reply.thread_id, [reply.id]);
  }
  return byThread;
}

export class ThreadSummaryReader {
  private readonly ranked = new Map<string, Promise<string[]>>();

  private async previewReplyIds(database: Database, channelId: string, threads: ReplyVersion[]) {
    let shareVersion: string | undefined;
    if (threads.some((thread) => thread.has_federated_replies)) {
      // The ranking groups remote actors by peer identity and name, including historical shares.
      const shares = await database.selectFrom("channel_shares").select(["id", "peer_id", "peer_name"])
        .where("channel_id", "=", channelId).orderBy("id").execute();
      shareVersion = createHash("sha256").update(JSON.stringify(shares)).digest("hex");
    }

    const pending: Promise<string[]>[] = [];
    const misses = new Map<string, string>();
    const failedSharedReads: string[] = [];
    for (const thread of threads) {
      if (!thread.reply_count) continue;
      // Replies are appended in sequence order and can only be removed. The live count and
      // maximum sequence identify the live set, including a deletion below the maximum.
      const key = JSON.stringify([channelId, thread.id, thread.reply_count, thread.latest_sequence,
        thread.has_federated_replies ? shareVersion : undefined]);
      const ranked = this.ranked.get(key);
      if (ranked) {
        this.ranked.delete(key);
        this.ranked.set(key, ranked);
        pending.push(ranked.catch(() => {
          // A failed connection in another request does not invalidate our snapshot.
          failedSharedReads.push(thread.id);
          return [];
        }));
      } else misses.set(key, thread.id);
    }

    if (misses.size) {
      // Start our own batch on the caller's transaction before awaiting another reader's batch.
      const batch = rankReplyIds(database, channelId, [...misses.values()]);
      for (const [key, threadId] of misses) {
        const ranked = batch.then((result) => result.get(threadId) ?? []);
        this.ranked.set(key, ranked);
        void ranked.catch(() => {
          if (this.ranked.get(key) === ranked) this.ranked.delete(key);
        });
        pending.push(ranked);
      }
      while (this.ranked.size > maxCachedPreviewVersions) this.ranked.delete(this.ranked.keys().next().value!);
    }
    const ids = (await Promise.all(pending)).flat();
    if (!failedSharedReads.length) return ids;
    const recovered = await rankReplyIds(database, channelId, failedSharedReads);
    return ids.concat(...recovered.values());
  }

  async read(database: Database, channelId: string, userId: string,
    threadIds: string[]): Promise<Record<string, ChatThreadSummary>> {
    return (await this.readForUsers(database, channelId, new Map([[userId, new Set(threadIds)]]))).get(userId)!;
  }

  async readForUsers(database: Database, channelId: string,
    threadsByUser: Map<string, Set<string>>): Promise<Map<string, Record<string, ChatThreadSummary>>> {
    const summaries = new Map<string, Record<string, ChatThreadSummary>>();
    const users: string[] = [];
    const requestedThreads: string[] = [];
    for (const [userId, threadIds] of threadsByUser) {
      summaries.set(userId, {});
      for (const threadId of threadIds) {
        users.push(userId);
        requestedThreads.push(threadId);
      }
    }
    if (!requestedThreads.length) return summaries;

    const threads = [...new Set(requestedThreads)];
    const common = new Map<string, PublicSummary>(threads.map((id) => [id, { replyCount: 0, people: [] }]));
    const counts = await database.selectFrom("messages as root")
      .leftJoin("messages as reply", (join) => join
        .onRef("reply.channel_id", "=", "root.channel_id").onRef("reply.thread_id", "=", "root.id").on("reply.deleted_at", "is", null))
      .where("root.channel_id", "=", channelId).where("root.id", "in", threads).where("root.thread_id", "is", null)
      .select(["root.id", sql<number>`count(reply.id)::int`.as("reply_count"),
        sql<string | null>`max(reply.sequence)`.as("latest_sequence"),
        sql<boolean | null>`bool_or(reply.channel_share_id is not null)`.as("has_federated_replies")])
      .groupBy("root.id").execute();
    for (const { id, reply_count } of counts) common.get(id)!.replyCount = reply_count;

    const replyIds = await this.previewReplyIds(database, channelId, counts);
    // Resolve mutable profile data in this transaction, including avatar visibility changes.
    const newest = replyIds.length ? await selectMessages(database).where("messages.channel_id", "=", channelId)
      .where("messages.id", "in", replyIds).orderBy("messages.sequence", "desc").execute() : [];
    for (const reply of newest) {
      if (!reply.thread_id) continue;
      const summary = common.get(reply.thread_id)!;
      summary.latest ??= reply.created_at.toISOString();
      summary.people.push({ ...savedAuthor(reply), ...(reply.is_guest && { guest: true }) });
    }

    for (const [userId, threadIds] of threadsByUser) {
      const viewer = summaries.get(userId)!;
      for (const id of threadIds) viewer[id] = { ...common.get(id)!, unreadCount: 0, readThrough: 0, following: false };
    }

    const following = followedThreads(database, sql<string>`viewer_positions.user_id`).select("root.id")
      .where("root.channel_id", "=", channelId).where("root.id", "=", sql<string>`viewer_positions.thread_id`);
    // Count the remaining replies once per distinct read position. A viewer at zero can
    // reuse the full reply count. Subtract replies by that viewer using the author index.
    const { rows: viewerRows } = await sql<ViewerSummary>`
      with viewer_positions as (
        select viewer.user_id, root.id as thread_id, coalesce(position.through_sequence, 0) as read_through
        from unnest(${users}::text[], ${requestedThreads}::uuid[]) as viewer(user_id, thread_id)
        join messages as root on root.id = viewer.thread_id
        left join read_positions as position on position.channel_id = root.channel_id
          and position.topic_id = root.id and position.user_id = viewer.user_id
        where root.channel_id = ${channelId} and root.thread_id is null
      ),
      unread_by_position as materialized (
        select bounds.thread_id, bounds.read_through, (
          select count(*)::int from messages as reply
          where reply.channel_id = ${channelId} and reply.thread_id = bounds.thread_id
            and reply.deleted_at is null and reply.sequence > bounds.read_through
        ) as unread_after
        from (select distinct thread_id, read_through from viewer_positions where read_through > 0) as bounds
      )
      select viewer_positions.*, unread_by_position.unread_after, exists (${following}) as following, (
        select count(*)::int from messages as reply
        where reply.channel_id = ${channelId} and reply.thread_id = viewer_positions.thread_id
          and reply.author_id = viewer_positions.user_id and reply.deleted_at is null and reply.sequence > viewer_positions.read_through
      ) as own_unread
      from viewer_positions
      left join unread_by_position using (thread_id, read_through)
    `.execute(database);
    for (const row of viewerRows) {
      const summary = summaries.get(row.user_id)![row.thread_id];
      summary.readThrough = cursorOf(row.read_through);
      summary.unreadCount = (row.unread_after ?? summary.replyCount) - row.own_unread;
      summary.following = row.following;
    }
    return summaries;
  }
}
