import { createHash } from "node:crypto";
import type { ChatThreadSummary } from "@eldstad/protocol";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { cursorOf, followedThreads, savedAuthor, selectMessages } from "./store-messages.js";

type ReplyVersion = { id: string; reply_count: number; latest_sequence: string | null; has_federated_replies: boolean | null };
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
        sql<string | null>`max(reply.sequence)`.as("latest_sequence"),
        sql<boolean | null>`bool_or(reply.channel_share_id is not null)`.as("has_federated_replies"),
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

    const replyIds = await this.previewReplyIds(database, channelId, counts);
    // Resolve mutable profile data in this transaction, including avatar visibility changes.
    const newest = replyIds.length ? await selectMessages(database).where("messages.channel_id", "=", channelId)
      .where("messages.id", "in", replyIds).orderBy("messages.sequence", "desc").execute() : [];
    for (const reply of newest) {
      if (!reply.thread_id) continue;
      const summary = summaries[reply.thread_id];
      summary.latest ??= reply.created_at.toISOString();
      summary.people.push({ ...savedAuthor(reply), ...(reply.is_guest && { guest: true }) });
    }
    return summaries;
  }
}
