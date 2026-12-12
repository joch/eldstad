import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { normalizeSlackPayload } from "../apps/server/dist/slack.js";
import { connect, migrate } from "../apps/server/dist/store.js";
import { deliverNextPush } from "../apps/server/dist/web-push.js";

const databaseUrl = process.env.ELDSTAD_PUSH_TEST_DATABASE_URL;
const publicOrigin = "https://eldstad.example";

function assertDestination(payload, messageId, expectedKind) {
  const { url, kind, web_push, notification } = JSON.parse(payload);
  assert.equal(url, "/messages/" + messageId);
  assert.equal(kind, expectedKind);
  assert.equal(web_push, 8030);
  assert.equal(notification.navigate, publicOrigin + url);
}

function device() {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys().toString("base64url");
  return {
    endpoint: "https://fcm.googleapis.com/wp/" + randomUUID(),
    keys: { p256dh: publicKey, auth: randomBytes(16).toString("base64url") },
  };
}

test("mention push queues authorized recipients once and respects read, enrollment, and channel state", {
  skip: databaseUrl ? false : "Set ELDSTAD_PUSH_TEST_DATABASE_URL to a fresh disposable loopback PostgreSQL database.",
}, async (t) => {
  const url = new URL(databaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
    "use a disposable loopback database");
  const { pool, store } = connect(databaseUrl, undefined, true);
  const disabled = connect(databaseUrl).store;
  t.after(async () => { await Promise.all([store.close(), disabled.close()]); });
  const { rows: [namespace] } = await pool.query("select to_regclass('public.installation') as installation");
  assert.equal(namespace.installation, null, "use an empty database");
  await migrate(pool);
  const users = new Map();
  await store.prepareDemo(async (email, name) => {
    const person = { id: randomUUID(), name, email };
    await pool.query('insert into "user" (id, name, email) values ($1, $2, $3)', [person.id, name, email]);
    users.set(name, person);
    return person;
  });
  const johnny = users.get("Johnny");
  const nora = users.get("Nora");
  const { defaultChannelId } = await store.listChannels(johnny.id);
  const state = await pool.query("select count(*)::int as count from mention_push_jobs");
  assert.equal(state.rows[0].count, 0);

  const draft = (threadId = null) => ({
    idempotencyKey: randomUUID(), threadId, body: "@Nora can you check this? @Nora",
    references: [
      { kind: "user", id: nora.id, start: 0, end: 5 },
      { kind: "user", id: nora.id, start: 26, end: 31 },
    ],
  });
  const countJobs = async () => (await pool.query("select count(*)::int as count from mention_push_jobs")).rows[0].count;
  const attempts = [];
  const deliver = (outcome = "done") => deliverNextPush(store, async (subscription, payload, topic) => {
    attempts.push({ subscription, payload, topic });
    return outcome;
  }, publicOrigin, new AbortController().signal);

  const early = await store.post(johnny, draft(), defaultChannelId);
  assert.equal(await countJobs(), 0, "no opt-in, no queue");
  const optedIn = device();
  await store.subscribePush(nora.id, optedIn);
  await store.subscribePush(nora.id, optedIn);
  assert.equal(await countJobs(), 0, "subscribing does not send old mentions");
  await disabled.post(johnny, draft(), defaultChannelId);
  assert.equal(await countJobs(), 0, "disabled push never schedules delivery");

  const followed = draft(early.id);
  const current = await store.post(johnny, followed, defaultChannelId);
  assert.equal((await store.post(johnny, followed, defaultChannelId)).id, current.id);
  assert.equal(await countJobs(), 1, "same mention and send retry schedule once");
  await store.unsubscribePush(johnny.id, optedIn.endpoint);
  assert.deepEqual(new Set(await Promise.all([deliver(), deliver()])), new Set([true, false]));
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].subscription, optedIn);
  assertDestination(attempts[0].payload, current.id);
  assert.match(attempts[0].topic, /^[a-z0-9]{32}$/);
  assert.notEqual(attempts[0].topic, current.id.replaceAll("-", ""));
  assert.equal(await countJobs(), 0);

  const read = await store.post(johnny, draft(), defaultChannelId);
  await store.markRead(nora, { threadId: null, through: read.sequence }, defaultChannelId);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 1, "read mentions do not notify");

  const activityRead = await store.post(johnny, draft(), defaultChannelId);
  await store.markMentionRead(nora.id, activityRead.id);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 1, "acknowledging a mention directly in Activity suppresses its pending push");

  const changed = await store.post(johnny, draft(), defaultChannelId);
  await store.editMessage(johnny, defaultChannelId, changed.id, { body: "Any teammate can check.", expectedVersion: 0 });
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 1, "deleted mentions do not notify");

  const restricted = await store.createChannel(johnny.id, { name: "planning", visibility: "private", description: "" });
  await store.setPrivateChannelMember(johnny.id, restricted.id, nora.id, true);
  await store.post(johnny, draft(), restricted.id);
  await store.setPrivateChannelMember(johnny.id, restricted.id, nora.id, false);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 1, "removed channel members do not receive queued notifications");

  await store.post(johnny, draft(), defaultChannelId);
  await assert.rejects(store.subscribePush(johnny.id, { ...device(), endpoint: optedIn.endpoint }), { statusCode: 409 });
  await store.subscribePush(johnny.id, optedIn);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 1, "rebinding the device invalidates the old recipient's queue");

  const secondDevice = device();
  await store.subscribePush(nora.id, secondDevice);
  await store.post(johnny, draft(), defaultChannelId);
  await store.unsubscribePush(nora.id, secondDevice.endpoint);
  assert.equal(await countJobs(), 0, "unsubscribe removes work for that device");
  await store.subscribePush(nora.id, secondDevice);

  await store.post(johnny, draft(), defaultChannelId);
  assert.equal(await deliver("retry"), true);
  assert.equal(await deliver(), false, "transient failures wait before retrying");
  await pool.query("update mention_push_jobs set run_after = clock_timestamp() - interval '1 second'");
  assert.equal(await deliver("gone"), true);
  assert.equal(attempts[1].topic, attempts[2].topic, "retry uses the same opaque provider topic");
  assert.equal(await countJobs(), 0);
  await store.post(johnny, draft(), defaultChannelId);
  assert.equal(await countJobs(), 0, "permanently invalid subscriptions are removed");

  await store.subscribePush(nora.id, secondDevice);
  await store.post(johnny, draft(), defaultChannelId);
  await pool.query("update mention_push_jobs set expires_at = clock_timestamp() - interval '1 second'");
  assert.equal(await deliver(), false, "expired jobs do not notify");
  assert.equal(await countJobs(), 0);
  assert.equal(attempts.length, 3);

  const direct = await store.openDirectMessage(johnny.id, nora.id);
  const senderDevice = device();
  await store.unsubscribePush(johnny.id, optedIn.endpoint);
  await store.subscribePush(johnny.id, senderDevice);
  const dmDraft = { idempotencyKey: randomUUID(), threadId: null, body: "Here is the build for the phone." };
  const dm = await store.post(johnny, dmDraft, direct.id);
  assert.equal((await store.post(johnny, dmDraft, direct.id)).id, dm.id);
  assert.equal(await countJobs(), 1, "a DM without a mention notifies only the recipient once");
  assert.equal(await deliver(), true);
  assert.deepEqual(attempts[3].subscription, secondDevice);
  assertDestination(attempts[3].payload, dm.id, "direct");

  const reply = await store.post(nora, {
    idempotencyKey: randomUUID(), threadId: dm.id, body: "@Johnny it worked",
    references: [{ kind: "user", id: johnny.id, start: 0, end: 7 }],
  }, direct.id);
  assert.equal(await countJobs(), 1, "mentioning the recipient in a DM does not schedule a second push");
  await store.markRead(johnny, { threadId: dm.id, through: reply.sequence }, direct.id);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 4, "a DM already read in its thread is not sent");

  await t.test("followed replies are opt-in and reuse mention and DM delivery", async () => {
    attempts.length = 0;
    const send = (person, threadId = null, channelId = defaultChannelId) => store.post(person, {
      idempotencyKey: randomUUID(), threadId, body: "Checking thread notifications.",
    }, channelId);
    const root = await send(nora);
    await send(johnny, root.id);
    assert.deepEqual(await store.getPushPreferences(nora.id), { followedThreads: false, defaultChannelMode: null });
    assert.equal(await countJobs(), 0, "existing subscribers start with followed-reply push off");

    await store.setPushPreferences(nora.id, { followedThreads: true });
    assert.deepEqual(await store.getPushPreferences(nora.id), { followedThreads: true, defaultChannelMode: null });
    assert.deepEqual(await store.getPushPreferences(johnny.id), { followedThreads: false, defaultChannelMode: null });
    assert.equal(await deliver(), false, "enabling the preference does not send past replies");
    await send(nora, root.id);
    const anotherRoot = await send(johnny);
    await send(johnny, anotherRoot.id);
    assert.equal(await countJobs(), 0, "self replies, top-level posts, and unfollowed threads do not notify");

    const implicit = await send(johnny, root.id);
    assert.equal(await countJobs(), 1, "the author follows their thread by default");
    assert.equal(await deliver(), true);
    assert.deepEqual(attempts[0].subscription, secondDevice);
    assertDestination(attempts[0].payload, implicit.id, "thread");

    await send(nora, anotherRoot.id);
    await send(johnny, anotherRoot.id);
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 2, "previous participants also follow the thread");

    const explicitRoot = await send(johnny);
    await store.setThreadFollow(nora.id, explicitRoot.id, true);
    await send(johnny, explicitRoot.id);
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 3, "explicit followers receive replies without posting");

    const duplicate = await store.post(johnny, draft(root.id), defaultChannelId);
    assert.equal(await countJobs(), 1, "following and being mentioned create one job");
    assert.equal(await deliver(), true);
    assertDestination(attempts[3].payload, duplicate.id);

    await send(johnny, root.id);
    await store.setThreadFollow(nora.id, root.id, false);
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 4, "unfollowing overrides authorship before dispatch");
    await send(johnny, root.id);
    assert.equal(await countJobs(), 0, "an unfollowed thread stops creating jobs");
    await store.setThreadFollow(nora.id, root.id, true);

    const alreadyRead = await send(johnny, root.id);
    await store.markRead(nora, { threadId: root.id, through: alreadyRead.sequence }, defaultChannelId);
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 4, "reading a reply before dispatch suppresses its push");

    await send(johnny, root.id);
    await store.setPushPreferences(nora.id, { followedThreads: false });
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 4, "turning off followed replies before dispatch suppresses their push");
    const mentionOnly = await store.post(johnny, draft(root.id), defaultChannelId);
    assert.equal(await deliver(), true);
    assertDestination(attempts[4].payload, mentionOnly.id);

    const earlierMention = await store.post(johnny, draft(root.id), defaultChannelId);
    await store.setPushPreferences(nora.id, { followedThreads: true });
    await store.editMessage(johnny, defaultChannelId, earlierMention.id, { body: "Checking this now.", expectedVersion: 0 });
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 5, "a later opt-in does not make a queued mention eligible as a thread reply");

    await store.setPrivateChannelMember(johnny.id, restricted.id, nora.id, true);
    const privateRoot = await send(nora, null, restricted.id);
    await send(johnny, privateRoot.id, restricted.id);
    await store.setPrivateChannelMember(johnny.id, restricted.id, nora.id, false);
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, 5, "private channel membership is checked again at dispatch");

    const dmReply = await store.post(johnny, draft(dm.id), direct.id);
    assert.equal(await countJobs(), 1, "a DM thread reply with a mention creates one job");
    assert.equal(await deliver(), true);
    assertDestination(attempts[5].payload, dmReply.id, "direct");
    assert.equal(await deliver(), false);

    const mentionedInThread = await store.post(johnny, draft(root.id), defaultChannelId);
    await store.markMentionRead(nora.id, mentionedInThread.id);
    assert.equal(await deliver(), true);
    assertDestination(attempts.at(-1).payload, mentionedInThread.id, "thread");
  });

  await t.test("deleting a message cancels its push even after a worker claims the job", async () => {
    const message = await store.post(johnny, draft(), defaultChannelId);
    assert.equal(await countJobs(), 1);
    const claimed = await store.claimPush();
    assert.equal(claimed?.message_id, message.id);
    await store.deleteMessage(johnny.id, defaultChannelId, message.id);
    assert.equal(await store.authorizedPush(claimed), undefined);
    assert.equal(await countJobs(), 0);
    assert.equal(await deliver(), false);
  });

  await t.test("a channel preference changes only that member's future push notifications", async () => {
    const channel = await store.createChannel(johnny.id, { name: "push-settings", visibility: "private", description: "" });
    const send = (author, threadId = null, channelId = channel.id) => store.post(author, {
      idempotencyKey: randomUUID(), threadId, body: "Checking channel notifications.",
    }, channelId);
    async function expectDelivery(message, kind) {
      const before = attempts.length;
      assert.equal(await countJobs(), 1, "one job across applicable notification reasons");
      assert.equal(await deliver(), true);
      assert.equal(attempts.length, before + 1);
      const { subscription, payload } = attempts.at(-1);
      assert.deepEqual(subscription, secondDevice);
      assertDestination(payload, message.id, kind);
    }

    await assert.rejects(store.getChannelPushMode(nora.id, channel.id), { statusCode: 404 });
    await assert.rejects(store.setChannelPushMode(nora.id, channel.id, "all"), { statusCode: 404 });
    await store.setPrivateChannelMember(johnny.id, channel.id, nora.id, true);
    assert.equal(await store.getChannelPushMode(nora.id, channel.id), "default");
    await store.setPushPreferences(nora.id, { followedThreads: true });
    const root = await send(johnny);
    assert.equal(await deliver(), false);

    const earlierMention = await store.post(johnny, draft(), channel.id);
    await store.setChannelPushMode(nora.id, channel.id, "all");
    assert.equal(await store.getChannelPushMode(nora.id, channel.id), "all");
    assert.equal(await store.getChannelPushMode(nora.id, defaultChannelId), "default");
    assert.equal(await store.getChannelPushMode(johnny.id, channel.id), "default");
    await store.editMessage(johnny, channel.id, earlierMention.id, { body: "No individual action is needed.", expectedVersion: 0 });
    const beforeEarlierMention = attempts.length;
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, beforeEarlierMention, "a later all-messages selection does not promote a removed mention");
    assert.equal(await deliver(), false, "all messages does not replay old posts");
    await send(nora);
    await send(johnny, null, defaultChannelId);
    assert.equal(await deliver(), false, "self posts and ordinary posts in another channel do not notify");

    const post = await send(johnny);
    await expectDelivery(post, "channel");
    assert.equal(JSON.parse(attempts.at(-1).payload).notification.body, "You have a new channel message.");
    await expectDelivery(await send(johnny, root.id), "channel");
    const { webhook, secret } = await store.createWebhook(johnny.id, "Release checks", channel.id);
    const webhookPost = { ...normalizeSlackPayload({ text: "Build passed." }), deliveryKey: randomUUID() };
    const webhookMessage = await store.postWebhook(webhook.id, secret, webhookPost);
    assert.equal(await store.postWebhook(webhook.id, secret, webhookPost), webhookMessage);
    await expectDelivery({ id: webhookMessage }, "channel");
    const read = await send(johnny);
    await store.markRead(nora, { threadId: null, through: read.sequence }, channel.id);
    const beforeRead = attempts.length;
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, beforeRead, "reading the channel before dispatch suppresses its push");
    await store.setThreadFollow(nora.id, root.id, true);
    await expectDelivery(await store.post(johnny, draft(root.id), channel.id));
    const acknowledgedMention = await store.post(johnny, draft(root.id), channel.id);
    await store.markMentionRead(nora.id, acknowledgedMention.id);
    const beforeAcknowledgement = attempts.length;
    assert.equal(await deliver(), true);
    assert.equal(attempts.length, beforeAcknowledgement, "an acknowledged mention does not fall back to an ordinary push");

    const queued = await send(johnny);
    const claimed = await store.claimPush();
    assert.equal(claimed?.message_id, queued.id);
    await store.setChannelPushMode(nora.id, channel.id, "mentions");
    assert.equal(await store.authorizedPush(claimed), undefined, "mentions only suppresses an already-claimed ordinary post");
    await store.finishPush(claimed, "done");
    await send(johnny, root.id);
    assert.equal(await deliver(), false, "mentions only also suppresses followed replies");
    await expectDelivery(await store.post(johnny, draft(root.id), channel.id));

    const queuedMention = await store.post(johnny, draft(root.id), channel.id);
    const claimedMention = await store.claimPush();
    assert.equal(claimedMention?.message_id, queuedMention.id);
    await store.setChannelPushMode(nora.id, channel.id, "muted");
    assert.equal(await store.authorizedPush(claimedMention), undefined, "muting suppresses an already-claimed mention");
    await store.finishPush(claimedMention, "done");
    const mutedMention = await store.post(johnny, draft(root.id), channel.id);
    assert.equal(await deliver(), false, "muted mentions create no push job");
    const activity = await store.activity(nora.id);
    assert.equal(activity.mentions.find(({ messageId }) => messageId === mutedMention.id)?.unread, true,
      "muting leaves the unread mention in Activity");
    await expectDelivery(await send(johnny, null, direct.id), "direct");

    await store.setChannelPushMode(nora.id, channel.id, "default");
    assert.equal(await store.getChannelPushMode(nora.id, channel.id), "default");
    assert.equal(await deliver(), false, "unmuting does not replay missed notifications");
    await expectDelivery(await send(johnny, root.id), "thread");
    await expectDelivery(await store.post(johnny, draft(root.id), channel.id));

    await store.setChannelPushMode(nora.id, channel.id, "all");
    await send(johnny);
    assert.equal(await countJobs(), 1);
    await store.setChannelArchived(johnny.id, channel.id, true);
    assert.equal(await store.getChannelPushMode(nora.id, channel.id), "all");
    await assert.rejects(store.setChannelPushMode(nora.id, channel.id, "muted"), { statusCode: 409 });
    assert.equal(await deliver(), false, "archiving the channel drops pending alerts");
  });

  await t.test("group DMs notify only the other active participants and suppress duplicate reasons", async () => {
    const { workspace: { id: workspaceId } } = await store.snapshot(johnny, defaultChannelId);
    async function teammate(name) {
      const id = randomUUID();
      await pool.query('insert into "user" (id, name, email) values ($1, $2, $3)', [id, name, `${name.toLowerCase()}@example.test`]);
      await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [workspaceId, id]);
      const subscription = device();
      await store.subscribePush(id, subscription);
      return { id, subscription };
    }
    const carla = await teammate("Carla");
    await teammate("Outsider");
    const group = await store.openDirectMessage(johnny.id, [nora.id, carla.id]);
    const sendToGroup = (body, threadId = null, references) => ({ body, threadId, references, idempotencyKey: randomUUID() });
    const first = sendToGroup("The group has a new draft.");
    const root = await store.post(johnny, first, group.id);
    assert.equal((await store.post(johnny, first, group.id)).id, root.id);
    assert.equal(await countJobs(), 2);
    attempts.length = 0;
    assert.equal(await deliver(), true);
    assert.equal(await deliver(), true);
    assert.equal(await deliver(), false);
    assert.deepEqual(new Set(attempts.map(({ subscription }) => subscription.endpoint)),
      new Set([secondDevice.endpoint, carla.subscription.endpoint]));
    for (const attempt of attempts) assertDestination(attempt.payload, root.id, "direct");

    const reply = await store.post(johnny, sendToGroup("@Nora here are the notes", root.id, [
      { kind: "user", id: nora.id, start: 0, end: 5 },
    ]), group.id);
    assert.equal(await countJobs(), 2, "the mention adds no duplicate group notification");
    await store.markRead(nora, { threadId: root.id, through: reply.sequence }, group.id);
    await pool.query("update workspace_members set revoked_at = now() where workspace_id = $1 and user_id = $2", [workspaceId, carla.id]);
    assert.equal(await deliver(), true);
    assert.equal(await deliver(), true);
    assert.equal(await deliver(), false);
    assert.equal(attempts.length, 2, "read and revoked participants receive no pending notification");
    await store.post(johnny, sendToGroup("An update for the remaining group", root.id), group.id);
    assert.equal(await countJobs(), 1);
    assert.equal(await deliver(), true);
    assert.equal(attempts.at(-1).subscription.endpoint, secondDevice.endpoint);
  });
});
