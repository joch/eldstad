import type { ChannelPushMode, ChatNativePushSubscription, ChatPushPreferences, ChatPushSubscription, UpdateChatPushPreferences } from "@eldstad/protocol";
import { sql } from "kysely";
import { DatabaseError } from "pg";
import type { Database } from "./database-schema.js";
import type { NativePushPreviewContent } from "./native-push-preview.js";
import { RequestError, unavailable } from "./request-error.js";
import { isDirectChannel, isRoomChannel } from "./store-channel-queries.js";
import { activityPreview, followedThreads } from "./store-messages.js";

export interface PushJob {
  id: string;
  subscription_id: string | null;
  native_subscription_id: string | null;
  binding_id: string;
  message_id: string | null;
  attempts: number;
}

export type PushOutcome = "done" | "gone" | "retry";
export type PushKind = "direct" | "mention" | "thread" | "channel" | "moderation";
export type TargetedPush = { recipients?: string[]; threadRecipients?: string[] };
type RelaySubscription = { relayInstanceId: string; registrationId: string; workspaceId: string; expiresAt: Date; preview?: NativePushPreviewContent };
export type NativeRelayOrigins = { workspaceOrigin: string; relayOrigin: string | undefined };
export type AuthorizedPush = { kind: PushKind;
  subscription: ChatPushSubscription | { token: string; preview?: NativePushPreviewContent } | RelaySubscription };

const PUSH_RETRY_SECONDS = [5, 30, 120, 300];
export const PUSH_SUBSCRIPTION_LIMIT = 16;

// Use the same rule for enqueue and delivery so preference changes also affect pending jobs.
// Only the original unset mode consults the optional followed-thread push preference.
const effectiveChannelMode = sql<ChannelPushMode>`coalesce(nullif(member.push_mode, 'default'), workspace_member.default_channel_push, 'default')`;

// An installation serves one workspace. Never guess or write to multiple memberships
// if the account has ambiguous active membership during a workspace transition.
async function pushMembership(database: Database, userId: string) {
  const memberships = await database.selectFrom("workspace_members as member")
    .innerJoin("workspaces as workspace", "workspace.id", "member.workspace_id")
    .select(["member.workspace_id", "member.default_channel_push", "member.followed_thread_push",
      "member.moderation_report_push", "member.role", "workspace.demo"])
    .where("member.user_id", "=", userId).where("member.revoked_at", "is", null).limit(2).execute();
  if (memberships.length !== 1) throw unavailable();
  return memberships[0]!;
}

export async function getPushPreferences(database: Database, userId: string): Promise<ChatPushPreferences> {
  const membership = await pushMembership(database, userId);
  return {
    defaultChannelMode: membership.default_channel_push,
    followedThreads: membership.followed_thread_push,
    ...(!membership.demo && membership.role !== "member" && { moderationReports: membership.moderation_report_push }),
  };
}

export async function setPushPreferences(database: Database, userId: string,
  { defaultChannelMode, followedThreads, moderationReports }: UpdateChatPushPreferences): Promise<void> {
  const membership = await pushMembership(database, userId);
  let update = database.updateTable("workspace_members").set({
    default_channel_push: defaultChannelMode, followed_thread_push: followedThreads, moderation_report_push: moderationReports,
  }).where("workspace_id", "=", membership.workspace_id).where("user_id", "=", userId).where("revoked_at", "is", null);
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

export async function subscribeNativePush(database: Database, userId: string, sessionId: string,
  { installationId: rawInstallationId, token: rawToken, previewKey }: ChatNativePushSubscription,
  relay?: NativeRelayOrigins): Promise<void> {
  const installationId = rawInstallationId.toLowerCase();
  const token = rawToken.toLowerCase();
  const preview_key = previewKey === undefined ? null : Buffer.from(previewKey, "base64url");
  const conflictMessage = "This device is already registered for native notifications.";
  try {
    await database.transaction().execute(async (transaction) => {
      await transaction.selectFrom("user").select("id").where("id", "=", userId).forNoKeyUpdate().executeTakeFirstOrThrow();
      const membership = await transaction.selectFrom("workspace_members").select("workspace_id")
        .where("user_id", "=", userId).where("revoked_at", "is", null).forShare().executeTakeFirst();
      if (!membership) throw unavailable();
      const session = await transaction.selectFrom("session").select("id").where("id", "=", sessionId)
        .where("userId", "=", userId).where("expiresAt", ">", sql<Date>`clock_timestamp()`)
        .forKeyShare().executeTakeFirst();
      if (!session) throw new RequestError(401, "Sign in again to enable native notifications.");

      // Reclaim expired installations before counting devices. A live binding never moves to a different user or installation.
      await transaction.deleteFrom("native_push_subscriptions")
        .where((filter) => filter.or([filter("user_id", "=", userId), filter("installation_id", "=", installationId)]))
        .where(({ not, exists, selectFrom, ref }) => not(exists(selectFrom("session").select("id")
          .where("id", "=", ref("native_push_subscriptions.session_id"))
          .where("userId", "=", ref("native_push_subscriptions.user_id")).where("expiresAt", ">", sql<Date>`clock_timestamp()`))))
        .execute();
      const devices = await transaction.selectFrom("native_push_subscriptions").select("installation_id")
        .where("user_id", "=", userId).execute();
      if (devices.length >= PUSH_SUBSCRIPTION_LIMIT && !devices.some((device) => device.installation_id === installationId)) {
        throw new RequestError(422, "Disable native notifications on another device before adding this one.");
      }

      const saved = await transaction.insertInto("native_push_subscriptions").values({
        user_id: userId, session_id: sessionId, installation_id: installationId, token, preview_key,
      }).onConflict((conflict) => conflict.column("installation_id").doUpdateSet({
        session_id: sessionId, token, preview_key, relay_instance_id: null, relay_registration_id: null, relay_workspace_id: null,
        binding_id: sql<string>`case
          when native_push_subscriptions.session_id = ${sessionId} and native_push_subscriptions.token = ${token}
            then native_push_subscriptions.binding_id
          else gen_random_uuid() end`,
      }).where("native_push_subscriptions.user_id", "=", userId).where((filter) => {
        const direct = filter("native_push_subscriptions.relay_registration_id", "is", null);
        if (!relay) return direct;
        if (!relay.relayOrigin) return sql<boolean>`true`;
        // A legacy direct request cannot replace a live relay binding. An explicit direct fallback
        // can still replace a stale enrollment when this workspace no longer uses that relay.
        return filter.or([direct, filter.not(filter.exists(filter.selectFrom("workspace_push_relays")
          .select("instance_id").where("workspace_origin", "=", relay.workspaceOrigin).where("relay_origin", "=", relay.relayOrigin)
          .where("state", "=", "connected")
          .whereRef("instance_id", "=", "native_push_subscriptions.relay_instance_id")))]);
      }))
      .returning("id").executeTakeFirst();
      if (!saved) throw new RequestError(409, conflictMessage);
    });
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "native_push_subscriptions_token_key") {
      throw new RequestError(409, conflictMessage);
    }
    throw error;
  }
}

export async function unsubscribeNativePush(database: Database, userId: string, installationId: string): Promise<void> {
  // A device can turn off its own registration after signing back into the same account.
  await database.transaction().execute(async (transaction) => {
    const user = await transaction.selectFrom("user").select("id").where("id", "=", userId).forNoKeyUpdate().executeTakeFirst();
    if (!user) return;
    await transaction.deleteFrom("native_push_subscriptions").where("user_id", "=", userId)
      .where("installation_id", "=", installationId).execute();
    await transaction.deleteFrom("workspace_push_relay_pairings").where("user_id", "=", userId)
      .where("installation_id", "=", installationId).execute();
  });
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
    }).where("id", "=", due.id).returning(["id", "subscription_id", "native_subscription_id", "binding_id", "message_id", "attempts"])
      .executeTakeFirstOrThrow();
  });
}

function previewText(text: string, limit: number): string {
  return activityPreview(text.replace(/\p{Bidi_Control}/gu, "").replace(/\p{Cc}/gu, " "), limit);
}

export async function authorizedPush(database: Database, job: PushJob): Promise<AuthorizedPush | undefined> {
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
  const recipient = sql<string>`coalesce(web_device.user_id, native_device.user_id)`;
  const eligibleMention = sql<boolean>`(${isRoomChannel} and ${effectiveChannelMode} <> 'muted' and mention.activity_read = false)`;
  const row = await database.selectFrom("mention_push_jobs as job")
    .leftJoin("push_subscriptions as web_device", (join) => join.onRef("web_device.id", "=", "job.subscription_id")
      .onRef("web_device.binding_id", "=", "job.binding_id"))
    .leftJoin("native_push_subscriptions as native_device", (join) => join.onRef("native_device.id", "=", "job.native_subscription_id")
      .onRef("native_device.binding_id", "=", "job.binding_id"))
    .leftJoin("session as native_session", (join) => join.onRef("native_session.id", "=", "native_device.session_id")
      .onRef("native_session.userId", "=", "native_device.user_id").on("native_session.expiresAt", ">", sql<Date>`clock_timestamp()`))
    .innerJoin("messages as message", (join) => join.onRef("message.channel_id", "=", "job.channel_id")
      .onRef("message.id", "=", "job.message_id"))
    .innerJoin("channels as channel", "channel.id", "job.channel_id")
    .innerJoin("channel_members as member", (join) => join.onRef("member.channel_id", "=", "channel.id")
      .onRef("member.user_id", "=", recipient))
    .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.workspace_id", "=", "channel.workspace_id")
      .onRef("workspace_member.user_id", "=", recipient))
    .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "channel.id")
      .onRef("position.user_id", "=", recipient)
      .onRef("position.topic_id", "=", sql<string>`coalesce(message.thread_id, message.channel_id)`))
    .leftJoin("message_mention_recipients as mention", (join) => join
      .onRef("mention.channel_id", "=", "job.channel_id").onRef("mention.message_id", "=", "job.message_id")
      .onRef("mention.user_id", "=", recipient).on("mention.active", "=", true))
    .where("job.id", "=", job.id).where("job.attempts", "=", job.attempts)
    .where("job.expires_at", ">", sql<Date>`clock_timestamp()`).where("workspace_member.revoked_at", "is", null)
    .where((filter) => filter.or([filter("web_device.id", "is not", null), filter("native_session.id", "is not", null)]))
    .where("message.deleted_at", "is", null)
    .where("channel.archived_at", "is", null)
    .where(sql<boolean>`message.author_id is distinct from ${recipient}`)
    .where((filter) => filter.or([
      sql<boolean>`message.sequence > coalesce(position.through_sequence, 0)`, filter("mention.unread_edit", "=", true),
    ]))
    .select(["web_device.endpoint", "web_device.p256dh", "web_device.auth", "native_device.token",
      "native_device.relay_instance_id", "native_device.relay_registration_id", "native_device.relay_workspace_id",
      "native_device.user_id", "job.channel_id", "job.expires_at"])
    .$if(job.native_subscription_id !== null, (query) => query
      .leftJoin("user as preview_author", (join) => join.onRef("preview_author.id", "=", "message.author_id")
        .on("native_device.preview_key", "is not", null))
      .leftJoin("channel_webhooks as preview_hook", (join) => join.onRef("preview_hook.id", "=", "message.webhook_id")
        .on("native_device.preview_key", "is not", null))
      .select(["native_device.preview_key", sql<string | null>`coalesce(preview_author.name, preview_hook.name)`.as("preview_author")])
      .select([
        sql<string | null>`case when native_device.preview_key is not null then channel.name end`.as("preview_channel"),
        sql<string | null>`case when native_device.preview_key is not null then message.body end`.as("preview_body"),
      ]))
    .select((filter) => filter.case()
      .when(filter.or([
        filter.and([filter(recipient, "=", filter.ref("channel.direct_user_low")),
          filter("message.author_id", "=", filter.ref("channel.direct_user_high"))]),
        filter.and([filter(recipient, "=", filter.ref("channel.direct_user_high")),
          filter("message.author_id", "=", filter.ref("channel.direct_user_low"))]),
        sql<boolean>`${recipient} = any(channel.direct_group_ids) and message.author_id = any(channel.direct_group_ids)`,
      ])).then("direct" as const)
      .when(eligibleMention).then("mention" as const)
      .when(filter.and([
        isRoomChannel,
        filter(effectiveChannelMode, "=", "all"),
        filter("job.channel_message_eligible", "=", true),
        filter("mention.activity_read", "is distinct from", true),
      ])).then("channel" as const)
      .when(filter.and([
        isRoomChannel,
        filter.or([
          filter(effectiveChannelMode, "=", "default"),
          filter.and([filter(effectiveChannelMode, "=", "all"), filter("mention.activity_read", "is distinct from", true)]),
        ]),
        filter("job.followed_thread_eligible", "=", true),
        filter("workspace_member.followed_thread_push", "=", true),
        filter.exists(followedThreads(database, recipient).select("root.id")
          .where("root.channel_id", "=", filter.ref("job.channel_id"))
          .where("root.id", "=", filter.ref("message.thread_id"))),
      ])).then("thread" as const).end().as("kind")).executeTakeFirst();
  if (!row?.kind) return;
  if (row.token !== null || row.relay_registration_id !== null) {
    if (!row.user_id || !row.channel_id) return;
    // The per-recipient job ID acts as an opaque reference for either native transport.
    await database.insertInto("workspace_push_relay_destinations").values({
      reference: job.id, user_id: row.user_id, channel_id: row.channel_id, message_id: job.message_id,
    }).onConflict((conflict) => conflict.column("reference").doNothing()).execute();
    const author = row.preview_author && previewText(row.preview_author, 64);
    const channel = row.preview_channel && previewText(row.preview_channel, 64);
    const body = row.preview_body && previewText(row.preview_body, 180);
    const title = row.kind === "direct" ? author : author && channel && `${author} · #${channel}`;
    const preview = row.preview_key && title && body
      ? { key: row.preview_key.toString("base64url"), title, body } : undefined;
    if (row.token !== null) return { kind: row.kind, subscription: { token: row.token, ...(preview && { preview }) } };
    if (row.relay_instance_id && row.relay_registration_id && row.relay_workspace_id) {
      return { kind: row.kind, subscription: {
        relayInstanceId: row.relay_instance_id, registrationId: row.relay_registration_id, workspaceId: row.relay_workspace_id,
        expiresAt: row.expires_at, ...(preview && { preview }),
      } };
    }
  }
  if (row.endpoint !== null && row.p256dh !== null && row.auth !== null) {
    return { kind: row.kind, subscription: { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } } };
  }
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
    const subscriptionId = job.native_subscription_id ?? job.subscription_id;
    if (outcome === "gone" && subscriptionId !== null) {
      // A stale delivery must not remove a subscription rebound to another user or already claimed again.
      await transaction.deleteFrom(job.native_subscription_id ? "native_push_subscriptions" : "push_subscriptions")
        .where("id", "=", subscriptionId)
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
    .where(effectiveChannelMode, "in", ["default", "all"])
    .where("workspace_member.revoked_at", "is", null).where("workspace_member.followed_thread_push", "=", true)
    .where((filter) => filter.exists(followedThreads(database, filter.ref("member.user_id")).select("root.id")
      .where("root.channel_id", "=", channelId).where("root.id", "=", threadId)))
    .select("member.user_id").execute();
}

export async function queuePush(database: Database, channelId: string, messageId: string,
  { recipients = [], threadRecipients = [] }: TargetedPush, authorId: string | null | undefined,
  { web, native }: { web: boolean; native: boolean }) {
  // Only new posts can produce an ordinary channel notification. An edit can add mentions.
  const channelMessage = authorId === undefined ? sql<boolean>`false`
    : sql<boolean>`(${isRoomChannel} and ${effectiveChannelMode} = 'all' and member.user_id is distinct from ${authorId})`;
  const members = database.selectFrom("channel_members as member")
    .innerJoin("channels as channel", "channel.id", "member.channel_id")
    .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.user_id", "=", "member.user_id")
      .onRef("workspace_member.workspace_id", "=", "channel.workspace_id"))
    .where("member.channel_id", "=", channelId)
    .where("workspace_member.revoked_at", "is", null)
    .where((filter) => filter.or([isDirectChannel, filter(effectiveChannelMode, "!=", "muted")]));
  const userIds = [...new Set([...recipients, ...threadRecipients])];
  if (!userIds.length && authorId === undefined) return;
  const followers = new Set(threadRecipients);
  if (web) {
    const devices = await members.innerJoin("push_subscriptions as device", "device.user_id", "member.user_id")
      .select(["device.id as subscription_id", "device.binding_id", "device.user_id", channelMessage.as("channel_message_eligible")])
      .where((filter) => userIds.length ? filter.or([channelMessage, filter("device.user_id", "in", userIds)]) : channelMessage)
      .where(({ not, exists, selectFrom, ref }) => not(exists(selectFrom("message_mention_recipients")
        .select("user_id").where("channel_id", "=", channelId).where("message_id", "=", messageId)
        .where("user_id", "=", ref("device.user_id")).where("push_queued", "=", true))))
      .forKeyShare("device").execute();
    if (devices.length) {
      await database.insertInto("mention_push_jobs").values(devices.map(({ user_id, ...device }) => ({
        ...device, channel_id: channelId, message_id: messageId, followed_thread_eligible: followers.has(user_id),
      }))).onConflict((conflict) => conflict.columns(["subscription_id", "message_id"]).doNothing()).execute();
      await database.insertInto("message_mention_recipients").values([...new Set(devices.map(({ user_id }) => user_id))].map((user_id) => ({
        channel_id: channelId, message_id: messageId, user_id, push_queued: true,
      }))).onConflict((conflict) => conflict.columns(["channel_id", "message_id", "user_id"])
        .doUpdateSet({ push_queued: true })).execute();
    }
  }
  if (native) {
    const devices = await members.innerJoin("native_push_subscriptions as device", "device.user_id", "member.user_id")
      .innerJoin("session as native_session", (join) => join.onRef("native_session.id", "=", "device.session_id")
        .onRef("native_session.userId", "=", "device.user_id").on("native_session.expiresAt", ">", sql<Date>`clock_timestamp()`))
      .leftJoin("message_mention_recipients as mention", (join) => join.onRef("mention.channel_id", "=", "channel.id")
        .onRef("mention.user_id", "=", "device.user_id").on("mention.message_id", "=", messageId))
      // Edits can add room mentions, but must never trigger a new DM notification.
      .$if(authorId === undefined, (query) => query.where(isRoomChannel))
      .where("mention.native_push_queued", "is distinct from", true)
      .where((filter) => userIds.length ? filter.or([channelMessage, filter("device.user_id", "in", userIds)]) : channelMessage)
      .select(["device.id as native_subscription_id", "device.binding_id", "device.user_id", channelMessage.as("channel_message_eligible")])
      .forKeyShare("device").execute();
    if (devices.length) {
      await database.insertInto("mention_push_jobs").values(devices.map(({ user_id, ...device }) => ({
        ...device, channel_id: channelId, message_id: messageId, followed_thread_eligible: followers.has(user_id),
      }))).onConflict((conflict) => conflict.columns(["native_subscription_id", "message_id"]).doNothing()).execute();
      await database.insertInto("message_mention_recipients").values([...new Set(devices.map(({ user_id }) => user_id))].map((user_id) => ({
        channel_id: channelId, message_id: messageId, user_id, native_push_queued: true,
      }))).onConflict((conflict) => conflict.columns(["channel_id", "message_id", "user_id"])
        .doUpdateSet({ native_push_queued: true })).execute();
    }
  }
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
