import type { ChatAuthor } from "@eldstad/protocol";
import { sql, type SelectQueryBuilder } from "kysely";

export type AgentEventRow = {
  id: string;
  sequence: string;
  channel_id: string;
  channel_sequence: string;
  message_id: string;
  thread_id: string | null;
  created_at: Date;
};

export type AgentMessageEventRow = AgentEventRow & {
  body: string;
  authorId: string;
  authorKind: NonNullable<ChatAuthor["kind"]>;
};

const batchSize = 64;

export async function readAgentEventBatch<DB, TB extends keyof DB, Row extends { sequence: string }>(
  query: SelectQueryBuilder<DB, TB, Row>, head: string, after: string | null, since?: Date,
) {
  if (after === null || BigInt(after) >= BigInt(head)) {
    return { start: head, end: head, rows: [] as Row[], hasMore: false, truncated: after !== null && after !== head };
  }
  const pending = query.where(sql<boolean>`event.sequence > ${after} and event.sequence <= ${head}`);
  const eligible = since ? pending.where(sql<boolean>`event.created_at >= ${since}`) : pending;
  const rows: Row[] = await eligible.orderBy(sql.ref("event.sequence"), "asc").limit(batchSize + 1).execute();
  const hasMore = rows.length > batchSize;
  if (hasMore) rows.pop();
  const end = hasMore ? rows.at(-1)!.sequence : head;
  const truncated = since !== undefined && Boolean(await pending
    .where(sql<boolean>`event.created_at < ${since} and event.sequence <= ${end}`).limit(1).executeTakeFirst());
  const start = truncated ? (rows.length > 0 ? String(BigInt(rows[0].sequence) - 1n) : end) : after;
  return { start, end, rows, hasMore, truncated };
}
