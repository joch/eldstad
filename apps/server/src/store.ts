import { readFile, readdir } from "node:fs/promises";
import type { ChatMessage, ChatSnapshot, ChatUser, MarkReadInput, SendMessageInput } from "@eldstad/protocol";
import { type ColumnType, type Generated, Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

type Sequence = ColumnType<string, string | number | bigint, string | number | bigint>;
type MessageRow = {
  id: Generated<string>;
  channel_id: string;
  author_id: string;
  body: string;
  created_at: Generated<Date>;
  sequence: Sequence;
  thread_id: string | null;
  idempotency_key: string;
};

interface Tables {
  installation: { id: Generated<string> };
  user: { id: string; name: string; email: string };
  workspaces: { id: Generated<string>; installation_id: string; slug: string; name: string; demo: Generated<boolean> };
  channels: { id: Generated<string>; workspace_id: string; name: string; description: Generated<string>; event_sequence: Generated<string> };
  channel_members: { channel_id: string; user_id: string };
  messages: MessageRow;
  read_positions: { channel_id: string; user_id: string; topic_id: string; through_sequence: Sequence };
  channel_events: {
    id: Generated<string>;
    channel_id: string;
    sequence: Sequence;
    kind: "message.created" | "read.updated";
    subject_id: string;
    viewer_id: string | null;
  };
}

type Database = Kysely<Tables>;
type MessageRecord = {
  id: string;
  author_id: string;
  body: string;
  created_at: Date;
  sequence: string;
  thread_id: string | null;
};

export class RequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

const REPLAY_LIMIT = 256;

function cursorOf(sequence: string): number {
  const cursor = Number(sequence);
  if (!Number.isSafeInteger(cursor)) throw new Error("Chat sequence is outside the supported range.");
  return cursor;
}

function messageOf(row: MessageRecord, authorName: string): ChatMessage {
  return {
    id: row.id,
    author: { id: row.author_id, name: authorName },
    body: row.body,
    createdAt: row.created_at.toISOString(),
    sequence: cursorOf(row.sequence),
    threadId: row.thread_id,
  };
}

export function connect(connectionString: string): { pool: Pool; store: ChatStore } {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, max: 12 });
  const database = new Kysely<Tables>({ dialect: new PostgresDialect({ pool }) });
  return { pool, store: new ChatStore(database) };
}

export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  const directory = new URL("../migrations/", import.meta.url);
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(45081, 1)");
    await client.query("create table if not exists eldstad_migrations (name text primary key, applied_at timestamptz not null default now())");
    const applied = new Set((await client.query<{ name: string }>("select name from eldstad_migrations")).rows.map((row) => row.name));
    const files = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    if (files.length === 0) throw new Error("Eldstad migrations are missing.");
    for (const file of files) {
      if (applied.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), "utf8"));
      await client.query("insert into eldstad_migrations (name) values ($1)", [file]);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export class ChatStore {
  constructor(private readonly db: Database) {}

  async ready(): Promise<void> {
    await this.db.selectFrom("installation").select("id").executeTakeFirstOrThrow();
  }

  close(): Promise<void> {
    return this.db.destroy();
  }

  async prepareDemo(signUp: (email: string, name: string) => Promise<ChatUser>): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await sql`select pg_advisory_xact_lock(45081, 2)`.execute(transaction);
      const installation = await transaction.selectFrom("installation").select("id").executeTakeFirstOrThrow();
      const workspace = await transaction.insertInto("workspaces")
        .values({ installation_id: installation.id, slug: "eldstad-demo", name: "Eldstad", demo: true })
        .onConflict((conflict) => conflict.columns(["installation_id", "slug"]).doNothing())
        .returning("id").executeTakeFirst()
        ?? await transaction.selectFrom("workspaces").select("id")
          .where("installation_id", "=", installation.id).where("slug", "=", "eldstad-demo").executeTakeFirstOrThrow();
      const channel = await transaction.insertInto("channels")
        .values({ workspace_id: workspace.id, name: "releases", description: "Deploys, checks, and release decisions" })
        .onConflict((conflict) => conflict.columns(["workspace_id", "name"]).doNothing())
        .returning("id").executeTakeFirst()
        ?? await transaction.selectFrom("channels").select("id")
          .where("workspace_id", "=", workspace.id).where("name", "=", "releases").executeTakeFirstOrThrow();

      for (const [email, name] of [["johnny@example.test", "Johnny"], ["nora@example.test", "Nora"]]) {
        const user = await transaction.selectFrom("user").select("id").where("email", "=", email).executeTakeFirst()
          ?? await signUp(email, name);
        await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: user.id })
          .onConflict((conflict) => conflict.doNothing()).execute();
      }
    });
  }

  async checkNonDemo(): Promise<void> {
    const demo = await this.db.selectFrom("workspaces").select("id").where("demo", "=", true).executeTakeFirst();
    if (demo) throw new Error("Use a separate PostgreSQL database when disabling the local demo.");
  }

  private async memberChannel(database: Database, userId: string) {
    const channel = await database.selectFrom("channel_members as membership")
      .innerJoin("channels as channel", "channel.id", "membership.channel_id")
      .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
      .select(["channel.id", "channel.name", "channel.description", "channel.event_sequence", "workspace.id as workspace_id", "workspace.name as workspace_name"])
      .where("membership.user_id", "=", userId).orderBy("channel.id").executeTakeFirst();
    if (!channel) throw new RequestError(403, "You do not have access to a channel.");
    return channel;
  }

  async snapshot(user: ChatUser): Promise<ChatSnapshot> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, user.id);
      const messages = await transaction.selectFrom("messages")
        .innerJoin("user", "user.id", "messages.author_id")
        .selectAll("messages").select("user.name as author_name")
        .where("channel_id", "=", channel.id).orderBy("sequence").execute();
      const positions = await transaction.selectFrom("read_positions").select(["topic_id", "through_sequence"])
        .where("channel_id", "=", channel.id).where("user_id", "=", user.id).execute();
      return {
        user,
        workspace: { id: channel.workspace_id, name: channel.workspace_name },
        channel: { id: channel.id, name: channel.name, description: channel.description },
        messages: messages.map((row) => messageOf(row, row.author_name)),
        readPositions: Object.fromEntries(positions.map((row) => [row.topic_id, cursorOf(row.through_sequence)])),
        cursor: cursorOf(channel.event_sequence),
      };
    });
  }

  private async lockChannel(database: Database, userId: string): Promise<string> {
    const channel = await this.memberChannel(database, userId);
    await database.selectFrom("channels").select("id").where("id", "=", channel.id).forUpdate().executeTakeFirstOrThrow();
    const membership = await database.selectFrom("channel_members").select("channel_id")
      .where("channel_id", "=", channel.id).where("user_id", "=", userId).forKeyShare().executeTakeFirst();
    if (!membership) throw new RequestError(403, "You do not have access to this channel.");
    return channel.id;
  }

  private async nextSequence(database: Database, channelId: string): Promise<string> {
    // The channel lock is held until commit, so replay order also follows commit order.
    const row = await database.updateTable("channels").set("event_sequence", sql`event_sequence + 1`)
      .where("id", "=", channelId).returning("event_sequence").executeTakeFirstOrThrow();
    return row.event_sequence;
  }

  private async checkThread(database: Database, channelId: string, threadId: string | null): Promise<void> {
    if (threadId === null) return;
    const thread = await database.selectFrom("messages").select("id")
      .where("id", "=", threadId).where("channel_id", "=", channelId).where("thread_id", "is", null).executeTakeFirst();
    if (!thread) throw new RequestError(404, "That thread does not exist in this channel.");
  }

  async post(user: ChatUser, input: SendMessageInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      const channelId = await this.lockChannel(transaction, user.id);
      const existing = await transaction.selectFrom("messages").selectAll()
        .where("channel_id", "=", channelId).where("author_id", "=", user.id)
        .where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();

      if (existing) {
        if (existing.body !== input.body || existing.thread_id !== input.threadId) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        return messageOf(existing, user.name);
      }

      await this.checkThread(transaction, channelId, input.threadId);
      const sequence = await this.nextSequence(transaction, channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: channelId,
        author_id: user.id,
        body: input.body,
        idempotency_key: input.idempotencyKey,
        thread_id: input.threadId,
        sequence,
      }).returningAll().executeTakeFirstOrThrow();
      await transaction.insertInto("channel_events").values({
        channel_id: channelId, sequence, kind: "message.created", subject_id: message.id, viewer_id: null,
      }).execute();
      return messageOf(message, user.name);
    });
  }

  async markRead(user: ChatUser, input: MarkReadInput): Promise<number> {
    return this.db.transaction().execute(async (transaction) => {
      const channelId = await this.lockChannel(transaction, user.id);
      await this.checkThread(transaction, channelId, input.threadId);
      const topicId = input.threadId ?? channelId;
      const existing = await transaction.selectFrom("read_positions").select("through_sequence")
        .where("channel_id", "=", channelId).where("user_id", "=", user.id).where("topic_id", "=", topicId).executeTakeFirst();
      const current = existing ? cursorOf(existing.through_sequence) : 0;
      if (input.through <= current) return current;

      const message = await transaction.selectFrom("messages").select("id")
        .where("channel_id", "=", channelId).where("sequence", "=", String(input.through))
        .where("thread_id", input.threadId === null ? "is" : "=", input.threadId).executeTakeFirst();
      if (!message) throw new RequestError(400, "That read position is outside this conversation.");

      await transaction.insertInto("read_positions").values({
        channel_id: channelId, user_id: user.id, topic_id: topicId, through_sequence: input.through,
      }).onConflict((conflict) => conflict.columns(["channel_id", "user_id", "topic_id"])
        .doUpdateSet({ through_sequence: input.through })).execute();
      const sequence = await this.nextSequence(transaction, channelId);
      await transaction.insertInto("channel_events").values({
        channel_id: channelId, sequence, kind: "read.updated", subject_id: topicId, viewer_id: user.id,
      }).execute();
      return input.through;
    });
  }

  async eventCursor(userId: string, after: number): Promise<{ scanned: number; change: number | null }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId);
      const current = cursorOf(channel.event_sequence);
      if (after === current) return { scanned: current, change: null };
      if (after > current || current - after > REPLAY_LIMIT) return { scanned: current, change: current };

      const events = await transaction.selectFrom("channel_events").select("sequence")
        .where("channel_id", "=", channel.id).where("sequence", ">", String(after))
        .where((filter) => filter.or([filter("viewer_id", "is", null), filter("viewer_id", "=", userId)]))
        .orderBy("sequence", "desc").limit(1).executeTakeFirst();
      // The browser refreshes its authorized snapshot, so one hint can cover a batch.
      return { scanned: current, change: events ? cursorOf(events.sequence) : null };
    });
  }
}
