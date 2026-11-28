import type { ChatMessagePage } from "@eldstad/protocol";
import type { Database } from "./database-schema.js";
import { cursorOf, selectMessages, visibleMessage, type AttributedMessage } from "./store-messages.js";

export type HistoryBounds = { before?: number; after?: number };
const pageSize = 50;

type MessageRowsPage = Omit<ChatMessagePage, "messages"> & { rows: AttributedMessage[] };

export async function selectHistoryPage(database: Database, channelId: string, threadId: string | null,
  { before, after, around }: HistoryBounds & { around?: string }): Promise<MessageRowsPage> {
  const messages = database.selectFrom("messages").where("messages.channel_id", "=", channelId)
    .where("messages.thread_id", threadId === null ? "is" : "=", threadId).where(visibleMessage("messages"));
  const projection = selectMessages(database).where("messages.channel_id", "=", channelId)
    .where("messages.thread_id", threadId === null ? "is" : "=", threadId).where(visibleMessage("messages"));

  if (around !== undefined) {
    const half = pageSize / 2;
    const earlier = await projection.where("messages.sequence", "<=", around)
      .orderBy("messages.sequence", "desc").limit(half + 1).execute();
    const later = await projection.where("messages.sequence", ">", around)
      .orderBy("messages.sequence", "asc").limit(half + 1).execute();
    const rows = [...earlier.slice(0, half).reverse(), ...later.slice(0, half)];
    return {
      rows,
      before: earlier.length > half ? cursorOf(rows[0].sequence) : undefined,
      after: later.length > half ? cursorOf(rows[rows.length - 1].sequence) : undefined,
    };
  }

  if (after !== undefined) {
    const later = await projection.where("messages.sequence", ">", String(after))
      .orderBy("messages.sequence", "asc").limit(pageSize + 1).execute();
    const rows = later.slice(0, pageSize);
    if (!rows.length) return { rows };
    const first = rows[0].sequence;
    const hasEarlier = await messages.select("messages.id").where("messages.sequence", "<", first).limit(1).executeTakeFirst();
    return { rows, before: hasEarlier ? cursorOf(first) : undefined,
      after: later.length > pageSize ? cursorOf(rows[rows.length - 1].sequence) : undefined };
  }

  const base = before === undefined ? projection : projection.where("messages.sequence", "<", String(before));
  const earlier = await base.orderBy("messages.sequence", "desc").limit(pageSize + 1).execute();
  const rows = earlier.slice(0, pageSize).reverse();
  if (!rows.length) return { rows };
  const last = rows[rows.length - 1].sequence;
  const hasLater = before !== undefined && await messages.select("messages.id").where("messages.sequence", ">", last).limit(1).executeTakeFirst();
  return { rows, before: earlier.length > pageSize ? cursorOf(rows[0].sequence) : undefined,
    after: hasLater ? cursorOf(last) : undefined };
}
