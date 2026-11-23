import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { ChannelWebhook, ChatAuthor, ChatMessage, ChatSnapshot, ChatUser, MarkReadInput, SendMessageInput, SlackMessageContent } from "@eldstad/protocol";
import { type ColumnType, type Generated, Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

type Sequence = ColumnType<string, string | number | bigint, string | number | bigint>;
type MessageRow = {
  id: Generated<string>;
  channel_id: string;
  author_id: string | null;
  body: string;
  created_at: Generated<Date>;
  sequence: Sequence;
  thread_id: string | null;
  idempotency_key: string;
  webhook_id: string | null;
  slack_content: SlackMessageContent | null;
  webhook_delivery_key: string | null;
};

interface Tables {
  installation: { id: Generated<string> };
  user: { id: string; name: string; email: string };
  workspaces: { id: Generated<string>; installation_id: string; slug: string; name: string; demo: Generated<boolean> };
  channels: { id: Generated<string>; workspace_id: string; name: string; description: Generated<string>; event_sequence: Generated<string> };
  channel_members: { channel_id: string; user_id: string; role: Generated<"owner" | "member"> };
  channel_webhooks: {
    id: Generated<string>;
    channel_id: string;
    name: string;
    secret_digest: string | null;
    created_at: Generated<Date>;
    rotated_at: Date | null;
    deleted_at: Date | null;
  };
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
  body: string;
  created_at: Date;
  sequence: string;
  thread_id: string | null;
  slack_content: SlackMessageContent | null;
};

type StoredWebhook = { id: string; name: string; created_at: Date; rotated_at: Date | null };
type WebhookPost = { body: string; content: SlackMessageContent; deliveryKey: string | null };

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

function messageOf(row: MessageRecord, author: ChatAuthor): ChatMessage {
  return {
    id: row.id,
    author,
    body: row.body,
    createdAt: row.created_at.toISOString(),
    sequence: cursorOf(row.sequence),
    threadId: row.thread_id,
    ...(row.slack_content && { slack: row.slack_content }),
  };
}

function webhookOf(row: StoredWebhook): ChannelWebhook {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString(), rotatedAt: row.rotated_at?.toISOString() ?? null };
}

function digestSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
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

      const people = [["johnny@example.test", "Johnny", "owner"], ["nora@example.test", "Nora", "member"]] as const;
      for (const [email, name, role] of people) {
        const user = await transaction.selectFrom("user").select("id").where("email", "=", email).executeTakeFirst()
          ?? await signUp(email, name);
        await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: user.id, role })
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
      .select(["channel.id", "channel.name", "channel.description", "channel.event_sequence", "workspace.id as workspace_id", "workspace.name as workspace_name", "membership.role"])
      .where("membership.user_id", "=", userId).orderBy("channel.id").executeTakeFirst();
    if (!channel) throw new RequestError(403, "You do not have access to a channel.");
    return channel;
  }

  async snapshot(user: ChatUser): Promise<ChatSnapshot> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, user.id);
      const messages = await transaction.selectFrom("messages")
        .leftJoin("user", "user.id", "messages.author_id")
        .leftJoin("channel_webhooks", "channel_webhooks.id", "messages.webhook_id")
        .selectAll("messages").select(["user.name as author_name", "channel_webhooks.name as webhook_name"])
        .where("messages.channel_id", "=", channel.id).orderBy("messages.sequence").execute();
      const positions = await transaction.selectFrom("read_positions").select(["topic_id", "through_sequence"])
        .where("channel_id", "=", channel.id).where("user_id", "=", user.id).execute();
      return {
        user,
        workspace: { id: channel.workspace_id, name: channel.workspace_name },
        channel: { id: channel.id, name: channel.name, description: channel.description, canManageWebhooks: channel.role === "owner" },
        messages: messages.map((row) => {
          if (row.webhook_id && row.webhook_name) return messageOf(row, { id: row.webhook_id, name: row.webhook_name, kind: "integration" });
          if (row.author_id && row.author_name !== null) return messageOf(row, { id: row.author_id, name: row.author_name });
          throw new Error("A message is missing its author.");
        }),
        readPositions: Object.fromEntries(positions.map((row) => [row.topic_id, cursorOf(row.through_sequence)])),
        cursor: cursorOf(channel.event_sequence),
      };
    });
  }

  private async lockChannel(database: Database, channelId: string): Promise<void> {
    await database.selectFrom("channels").select("id").where("id", "=", channelId).forUpdate().executeTakeFirstOrThrow();
  }

  private async lockMemberChannel(database: Database, userId: string) {
    const { id } = await this.memberChannel(database, userId);
    await this.lockChannel(database, id);
    const membership = await database.selectFrom("channel_members").select(["channel_id", "role"])
      .where("channel_id", "=", id).where("user_id", "=", userId).forShare().executeTakeFirst();
    if (!membership) throw new RequestError(403, "You do not have access to this channel.");
    return membership;
  }

  private requireOwner(role: "owner" | "member"): void {
    if (role !== "owner") throw new RequestError(403, "Only the channel owner can manage webhooks.");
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
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, user.id);
      const existing = await transaction.selectFrom("messages").selectAll()
        .where("channel_id", "=", channelId).where("author_id", "=", user.id)
        .where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();

      if (existing) {
        if (existing.body !== input.body || existing.thread_id !== input.threadId) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        return messageOf(existing, { id: user.id, name: user.name });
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
      await this.recordPost(transaction, channelId, sequence, message.id);
      return messageOf(message, { id: user.id, name: user.name });
    });
  }

  private async recordPost(database: Database, channelId: string, sequence: string, messageId: string): Promise<void> {
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "message.created", subject_id: messageId, viewer_id: null,
    }).execute();
  }

  async listWebhooks(userId: string): Promise<ChannelWebhook[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId);
      this.requireOwner(channel.role);
      const rows = await transaction.selectFrom("channel_webhooks")
        .select(["id", "name", "created_at", "rotated_at"]).where("channel_id", "=", channel.id)
        .where("deleted_at", "is", null)
        .orderBy("created_at").orderBy("id").execute();
      return rows.map(webhookOf);
    });
  }

  async createWebhook(userId: string, name: string): Promise<{ webhook: ChannelWebhook; secret: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const membership = await this.lockMemberChannel(transaction, userId);
      this.requireOwner(membership.role);
      const secret = randomBytes(32).toString("base64url");
      const row = await transaction.insertInto("channel_webhooks")
        .values({ channel_id: membership.channel_id, name, secret_digest: digestSecret(secret) })
        .returning(["id", "name", "created_at", "rotated_at"]).executeTakeFirstOrThrow();
      return { webhook: webhookOf(row), secret };
    });
  }

  async rotateWebhook(userId: string, webhookId: string): Promise<{ webhook: ChannelWebhook; secret: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const membership = await this.lockMemberChannel(transaction, userId);
      this.requireOwner(membership.role);
      const secret = randomBytes(32).toString("base64url");
      const row = await transaction.updateTable("channel_webhooks")
        .set({ secret_digest: digestSecret(secret), rotated_at: new Date() })
        .where("id", "=", webhookId).where("channel_id", "=", membership.channel_id)
        .where("deleted_at", "is", null)
        .returning(["id", "name", "created_at", "rotated_at"]).executeTakeFirst();
      if (!row) throw new RequestError(404, "Webhook not found.");
      return { webhook: webhookOf(row), secret };
    });
  }

  async deleteWebhook(userId: string, webhookId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const membership = await this.lockMemberChannel(transaction, userId);
      this.requireOwner(membership.role);
      // Existing posts still reference this sender. Remove the credential and retain its attribution.
      const row = await transaction.updateTable("channel_webhooks")
        .set({ secret_digest: null, deleted_at: sql<Date>`coalesce(deleted_at, now())` })
        .where("id", "=", webhookId).where("channel_id", "=", membership.channel_id)
        .returning("id").executeTakeFirst();
      if (!row) throw new RequestError(404, "Webhook not found.");
    });
  }

  async postWebhook(webhookId: string, secret: string, input: WebhookPost): Promise<void> {
    const digest = digestSecret(secret);
    await this.db.transaction().execute(async (transaction) => {
      const webhook = await transaction.selectFrom("channel_webhooks").select(["channel_id", "secret_digest"])
        .where("id", "=", webhookId).where("deleted_at", "is", null).executeTakeFirst();
      if (!webhook?.secret_digest || !timingSafeEqual(Buffer.from(webhook.secret_digest, "hex"), Buffer.from(digest, "hex"))) {
        throw new RequestError(403, "invalid_token");
      }

      // Credential changes and delivery share the channel lock. Recheck authorization after acquiring it.
      await this.lockChannel(transaction, webhook.channel_id);
      const current = await transaction.selectFrom("channel_webhooks").select("id")
        .where("id", "=", webhookId).where("secret_digest", "=", digest).where("deleted_at", "is", null).executeTakeFirst();
      if (!current) throw new RequestError(403, "invalid_token");

      if (input.deliveryKey !== null) {
        const previous = await transaction.selectFrom("messages").select(["body", "slack_content"])
          .where("webhook_id", "=", webhookId).where("webhook_delivery_key", "=", input.deliveryKey).executeTakeFirst();
        if (previous) {
          if (previous.body !== input.body || !isDeepStrictEqual(previous.slack_content, input.content)) {
            throw new RequestError(409, "idempotency_conflict");
          }
          return;
        }
      }

      const sequence = await this.nextSequence(transaction, webhook.channel_id);
      const message = await transaction.insertInto("messages").values({
        channel_id: webhook.channel_id, webhook_id: webhookId, author_id: null, body: input.body,
        slack_content: input.content, webhook_delivery_key: input.deliveryKey, idempotency_key: randomUUID(), thread_id: null, sequence,
      }).returning("id").executeTakeFirstOrThrow();
      await this.recordPost(transaction, webhook.channel_id, sequence, message.id);
    });
  }

  async markRead(user: ChatUser, input: MarkReadInput): Promise<number> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, user.id);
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
