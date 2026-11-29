import type { ChatPushPreferences, ChatPushSubscription, UpdateChatPushPreferences } from "@eldstad/protocol";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { RequestError, unavailable } from "./request-error.js";
import { isDirectChannel, isRoomChannel } from "./store-channel-queries.js";
import { followedThreads } from "./store-messages.js";

export interface PushJob {
  id: string;
  subscription_id: string;
  binding_id: string;
  message_id: string | null;
  attempts: number;
}

export type PushOutcome = "done" | "gone" | "retry";
export type PushKind = "direct" | "mention" | "thread" | "channel" | "moderation";
export type TargetedPush = { recipients?: string[]; threadRecipients?: string[] };

const PUSH_RETRY_SECONDS = [5, 30, 120, 300];
const PUSH_SUBSCRIPTION_LIMIT = 16;

export async function getPushPreferences(database: Database, userId: string): Promise<ChatPushPreferences> {
  const membership = await database.selectFrom("workspace_members as member")
    .innerJoin("workspaces as workspace", "workspace.id", "member.workspace_id")
    .select(["member.followed_thread_push", "member.moderation_report_push", "member.role", "workspace.demo"])
    .where("member.user_id", "=", userId).where("member.revoked_at", "is", null).executeTakeFirst();
  if (!membership) throw unavailable();
  return { followedThreads: membership.followed_thread_push, ...(!membership.demo && membership.role !== "member"
    && { moderationReports: membership.moderation_report_push }) };
}

export async function setPushPreferences(database: Database, userId: string,
  { followedThreads, moderationReports }: UpdateChatPushPreferences): Promise<void> {
  let update = database.updateTable("workspace_members").set({ followed_thread_push: followedThreads,
    moderation_report_push: moderationReports }).where("user_id", "=", userId).where("revoked_at", "is", null);
  if (moderationReports !== undefined) {
    update = update.where("role", "in", ["owner", "admin"]).where("workspace_id", "in",
      database.selectFrom("workspaces").select("id").where("demo", "=", false));
  }
  if (await update.returning("user_id").executeTakeFirst()) return;
  if (moderationReports !== undefined) throw new RequestError(403, "Only workspace owners and admins can receive moderation alerts.");
  throw unavailable();
}

export async function subscribePush(database: Database, userId: string, { endpoint, keys }: ChatPushSubscription): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    await transaction.selectFrom("user").select("id").where("id", "=", userId).forNoKeyUpdate().executeTakeFirstOrThrow();
    const membership = await transaction.selectFrom("workspace_members").select("workspace_id")
      .where("user_id", "=", userId).where("revoked_at", "is", null).forShare().executeTakeFirst();
    if (!membership) throw unavailable();
    const devices = await transaction.selectFrom("push_subscriptions").select("endpoint").where("user_id", "=", userId).execute();
    if (devices.length >= PUSH_SUBSCRIPTION_LIMIT && !devices.some((device) => device.endpoint === endpoint)) {
      throw new RequestError(422, "Disable notifications on another device before adding this one.");
    }
    const saved = await transaction.insertInto("push_subscriptions").values({
      user_id: userId, endpoint, p256dh: keys.p256dh, auth: keys.auth,
    }).onConflict((conflict) => conflict.column("endpoint").doUpdateSet({
      user_id: userId, p256dh: keys.p256dh, auth: keys.auth,
      binding_id: sql<string>`case
        when push_subscriptions.user_id = ${userId} and push_subscriptions.p256dh = ${keys.p256dh}
          and push_subscriptions.auth = ${keys.auth} then push_subscriptions.binding_id
        else gen_random_uuid() end`,
    }).where((filter) => filter.or([
      filter("push_subscriptions.user_id", "=", userId),
      filter.and([
        filter("push_subscriptions.p256dh", "=", keys.p256dh),
        filter("push_subscriptions.auth", "=", keys.auth),
      ]),
    ]))).returning("id").executeTakeFirst();
    if (!saved) throw new RequestError(409, "Create a new notification subscription on this device.");
  });
}

export async function unsubscribePush(database: Database, userId: string, endpoint: string): Promise<void> {
  await database.deleteFrom("push_subscriptions").where("user_id", "=", userId).where("endpoint", "=", endpoint).execute();
}

export async function claimPush(database: Database): Promise<PushJob | undefined> {
  await database.deleteFrom("mention_push_jobs").where((filter) => filter.or([
    filter("expires_at", "<=", sql<Date>`clock_timestamp()`),
    filter.and([filter("attempts", "=", PUSH_RETRY_SECONDS.length + 1), filter("run_after", "<=", sql<Date>`clock_timestamp()`)]),
  ])).execute();

  return database.transaction().execute(async (transaction) => {
    const due = await transaction.selectFrom("mention_push_jobs").select("id")
      .where("run_after", "<=", sql<Date>`clock_timestamp()`).where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .where("attempts", "<", PUSH_RETRY_SECONDS.length + 1).orderBy("run_after").orderBy("id")
      .limit(1).forUpdate().skipLocked().executeTakeFirst();
    if (!due) return undefined;
    return transaction.updateTable("mention_push_jobs").set({
      attempts: sql<number>`attempts + 1`,
      run_after: sql<Date>`clock_timestamp() + interval '30 seconds'`,
    }).where("id", "=", due.id).returning(["id", "subscription_id", "binding_id", "message_id", "attempts"]).executeTakeFirstOrThrow();
  });
}

export async function authorizedPush(database: Database, job: PushJob): Promise<{ subscription: ChatPushSubscription; kind: PushKind } | undefined> {
  if (job.message_id === null) {
    const row = await database.selectFrom("mention_push_jobs as job")
      .innerJoin("workspace_moderation_reports as report", "report.id", "job.report_id")
      .innerJoin("push_subscriptions as device", (join) => join.onRef("device.id", "=", "job.subscription_id")
        .onRef("device.binding_id", "=", "job.binding_id"))
      .innerJoin("workspace_members as member", (join) => join.onRef("member.workspace_id", "=", "report.workspace_id")
        .onRef("member.user_id", "=", "device.user_id"))
      .where("job.id", "=", job.id).where("job.attempts", "=", job.attempts).where("job.expires_at", ">", sql<Date>`clock_timestamp()`)
      .where("report.resolved_at", "is", null).whereRef("report.target_user_id", "!=", "device.user_id")
      .where("member.revoked_at", "is", null).where("member.role", "in", ["owner", "admin"]).where("member.moderation_report_push", "=", true)
      .select(["device.endpoint", "device.p256dh", "device.auth"]).executeTakeFirst();
    if (!row) return;
    return { kind: "moderation", subscription: { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } } };
  }
  const row = await database.selectFrom("mention_push_jobs as job")
    .innerJoin("push_subscriptions as device", (join) => join.onRef("device.id", "=", "job.subscription_id")
      .onRef("device.binding_id", "=", "job.binding_id"))
    .innerJoin("messages as message", (join) => join.onRef("message.channel_id", "=", "job.channel_id")
      .onRef("message.id", "=", "job.message_id"))
    .innerJoin("channels as channel", "channel.id", "job.channel_id")
    .innerJoin("channel_members as member", (join) => join.onRef("member.channel_id", "=", "channel.id")
      .onRef("member.user_id", "=", "device.user_id"))
    .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.workspace_id", "=", "channel.workspace_id")
      .onRef("workspace_member.user_id", "=", "device.user_id"))
    .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "channel.id")
      .onRef("position.user_id", "=", "device.user_id")
      .onRef("position.topic_id", "=", sql<string>`coalesce(message.thread_id, message.channel_id)`))
    .leftJoin("message_mention_recipients as mention", (join) => join
      .onRef("mention.channel_id", "=", "job.channel_id").onRef("mention.message_id", "=", "job.message_id")
      .onRef("mention.user_id", "=", "device.user_id").on("mention.active", "=", true))
    .where("job.id", "=", job.id).where("job.attempts", "=", job.attempts)
    .where("job.expires_at", ">", sql<Date>`clock_timestamp()`).where("workspace_member.revoked_at", "is", null)
    .where("message.deleted_at", "is", null)
    .where("channel.archived_at", "is", null)
    .where(sql<boolean>`message.author_id is distinct from device.user_id`)
    .where((filter) => filter.or([
      sql<boolean>`message.sequence > coalesce(position.through_sequence, 0)`, filter("mention.unread_edit", "=", true),
    ]))
    .select(["device.endpoint", "device.p256dh", "device.auth"])
    .select((filter) => filter.case()
      .when(filter.or([
        filter.and([filter("device.user_id", "=", filter.ref("channel.direct_user_low")),
          filter("message.author_id", "=", filter.ref("channel.direct_user_high"))]),
        filter.and([filter("device.user_id", "=", filter.ref("channel.direct_user_high")),
          filter("message.author_id", "=", filter.ref("channel.direct_user_low"))]),
        sql<boolean>`device.user_id = any(channel.direct_group_ids) and message.author_id = any(channel.direct_group_ids)`,
      ])).then("direct" as const)
      .when(filter.and([
        isRoomChannel,
        filter("member.push_mode", "!=", "muted"),
        filter("mention.activity_read", "=", false),
      ])).then("mention" as const)
      .when(filter.and([
        isRoomChannel,
        filter("member.push_mode", "=", "all"),
        filter("job.channel_message_eligible", "=", true),
        filter("mention.activity_read", "is distinct from", true),
      ])).then("channel" as const)
      .when(filter.and([
        isRoomChannel,
        filter.or([
          filter("member.push_mode", "=", "default"),
          filter.and([filter("member.push_mode", "=", "all"), filter("mention.activity_read", "is distinct from", true)]),
        ]),
        filter("job.followed_thread_eligible", "=", true),
        filter("workspace_member.followed_thread_push", "=", true),
        filter.exists(followedThreads(database, filter.ref("device.user_id")).select("root.id")
          .where("root.channel_id", "=", filter.ref("job.channel_id"))
          .where("root.id", "=", filter.ref("message.thread_id"))),
      ])).then("thread" as const).end().as("kind")).executeTakeFirst();
  if (!row?.kind) return;
  return { kind: row.kind, subscription: { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } } };
}

export async function finishPush(database: Database, job: PushJob, outcome: PushOutcome): Promise<void> {
  const retryDelay = PUSH_RETRY_SECONDS[job.attempts - 1];
  if (outcome === "retry" && retryDelay !== undefined) {
    await database.updateTable("mention_push_jobs")
      .set({ run_after: sql<Date>`clock_timestamp() + ${retryDelay} * interval '1 second'` })
      .where("id", "=", job.id).where("attempts", "=", job.attempts).execute();
    return;
  }
  await database.transaction().execute(async (transaction) => {
    if (outcome === "gone") {
      // A stale delivery must not remove a subscription rebound to another user or already claimed again.
      await transaction.deleteFrom("push_subscriptions").where("id", "=", job.subscription_id)
        .where("binding_id", "=", job.binding_id)
        .where((filter) => filter.exists(filter.selectFrom("mention_push_jobs").select("id")
          .where("id", "=", job.id).where("attempts", "=", job.attempts))).execute();
    }
    await transaction.deleteFrom("mention_push_jobs").where("id", "=", job.id).where("attempts", "=", job.attempts).execute();
  });
}

export async function threadPushRecipients(database: Database, workspaceId: string, channelId: string, threadId: string, authorId: string) {
  return database.selectFrom("channel_members as member")
    .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.user_id", "=", "member.user_id")
      .on("workspace_member.workspace_id", "=", workspaceId))
    .where("member.channel_id", "=", channelId).where("member.user_id", "!=", authorId)
    .where("member.push_mode", "in", ["default", "all"])
    .where("workspace_member.revoked_at", "is", null).where("workspace_member.followed_thread_push", "=", true)
    .where((filter) => filter.exists(followedThreads(database, filter.ref("member.user_id")).select("root.id")
      .where("root.channel_id", "=", channelId).where("root.id", "=", threadId)))
    .select("member.user_id").execute();
}

export async function queuePush(database: Database, channelId: string, messageId: string,
  { recipients = [], threadRecipients = [] }: TargetedPush, authorId?: string | null) {
  const userIds = [...new Set([...recipients, ...threadRecipients])];
  if (!userIds.length && authorId === undefined) return;
  // Only new posts can produce an ordinary channel notification. An edit can add mentions.
  const channelMessage = authorId === undefined ? sql<boolean>`false`
    : sql<boolean>`(${isRoomChannel} and member.push_mode = 'all' and member.user_id is distinct from ${authorId})`;
  const devices = await database.selectFrom("push_subscriptions as device")
    .innerJoin("channel_members as member", (join) => join.onRef("member.user_id", "=", "device.user_id").on("member.channel_id", "=", channelId))
    .innerJoin("channels as channel", "channel.id", "member.channel_id")
    .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.user_id", "=", "member.user_id")
      .onRef("workspace_member.workspace_id", "=", "channel.workspace_id"))
    .select(["device.id as subscription_id", "device.binding_id", "device.user_id", channelMessage.as("channel_message_eligible")])
    .where("workspace_member.revoked_at", "is", null)
    .where((filter) => filter.or([isDirectChannel, filter("member.push_mode", "!=", "muted")]))
    .where((filter) => userIds.length ? filter.or([channelMessage, filter("device.user_id", "in", userIds)]) : channelMessage)
    .where(({ not, exists, selectFrom, ref }) => not(exists(selectFrom("message_mention_recipients")
      .select("user_id").where("channel_id", "=", channelId).where("message_id", "=", messageId)
      .where("user_id", "=", ref("device.user_id")).where("push_queued", "=", true))))
    .forKeyShare("device").execute();
  if (!devices.length) return;
  const followers = new Set(threadRecipients);
  await database.insertInto("mention_push_jobs").values(devices.map(({ user_id, ...device }) => ({
    ...device, channel_id: channelId, message_id: messageId, followed_thread_eligible: followers.has(user_id),
  }))).onConflict((conflict) => conflict.columns(["subscription_id", "message_id"]).doNothing()).execute();
  await database.insertInto("message_mention_recipients").values([...new Set(devices.map(({ user_id }) => user_id))].map((user_id) => ({
    channel_id: channelId, message_id: messageId, user_id, push_queued: true,
  }))).onConflict((conflict) => conflict.columns(["channel_id", "message_id", "user_id"])
    .doUpdateSet({ push_queued: true })).execute();
}

export async function queueModerationPush(database: Database, workspaceId: string, reportId: string, targetUserId: string) {
  await database.insertInto("mention_push_jobs").columns(["subscription_id", "binding_id", "report_id"])
    .expression(database.selectFrom("push_subscriptions as device")
      .innerJoin("workspace_members as member", (join) => join.onRef("member.user_id", "=", "device.user_id")
        .on("member.workspace_id", "=", workspaceId))
      .where("member.revoked_at", "is", null).where("member.role", "in", ["owner", "admin"])
      .where("member.moderation_report_push", "=", true).where("member.user_id", "!=", targetUserId)
      .select(["device.id", "device.binding_id", sql<string>`${reportId}::uuid`.as("report_id")]).forKeyShare("device"))
    .onConflict((conflict) => conflict.columns(["subscription_id", "report_id"]).doNothing()).execute();
}
