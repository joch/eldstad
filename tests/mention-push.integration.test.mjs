import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { connect, migrate } from "../apps/server/dist/store.js";
import { deliverNextPush } from "../apps/server/dist/web-push.js";

const databaseUrl = process.env.ELDSTAD_PUSH_TEST_DATABASE_URL;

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
  }, new AbortController().signal);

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
  assert.deepEqual(JSON.parse(attempts[0].payload), { url: "/messages/" + current.id });
  assert.match(attempts[0].topic, /^[a-z0-9]{32}$/);
  assert.notEqual(attempts[0].topic, current.id.replaceAll("-", ""));
  assert.equal(await countJobs(), 0);

  const read = await store.post(johnny, draft(), defaultChannelId);
  await store.markRead(nora, { threadId: null, through: read.sequence }, defaultChannelId);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 1, "read mentions do not notify");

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
  assert.deepEqual(JSON.parse(attempts[3].payload), { url: "/messages/" + dm.id, kind: "direct" });

  const reply = await store.post(nora, {
    idempotencyKey: randomUUID(), threadId: dm.id, body: "@Johnny it worked",
    references: [{ kind: "user", id: johnny.id, start: 0, end: 7 }],
  }, direct.id);
  assert.equal(await countJobs(), 1, "mentioning the recipient in a DM does not schedule a second push");
  await store.markRead(johnny, { threadId: dm.id, through: reply.sequence }, direct.id);
  assert.equal(await deliver(), true);
  assert.equal(attempts.length, 4, "a DM already read in its thread is not sent");
});
