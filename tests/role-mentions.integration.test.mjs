import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { connect, migrate } from "../apps/server/dist/store.js";

const databaseUrl = process.env.ELDSTAD_ROLE_MENTION_TEST_DATABASE_URL;

function mention(kind, id, text, body) {
  const start = body.indexOf(text);
  assert.ok(start >= 0);
  return { kind, id, start, end: start + text.length };
}

test("role mentions capture the visible audience, deduplicate, and protect history across edits", {
  skip: databaseUrl ? false : "Set ELDSTAD_ROLE_MENTION_TEST_DATABASE_URL to a fresh disposable loopback PostgreSQL database.",
}, async (t) => {
  const database = new URL(databaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(database.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(database.hostname));
  const { pool, store } = connect(databaseUrl, undefined, true);
  t.after(() => store.close());
  const namespace = await pool.query("select to_regclass('public.installation') as installation");
  assert.equal(namespace.rows[0].installation, null, "use an empty database");
  await migrate(pool);
  const users = new Map();
  async function addPerson(email, name) {
    const person = { id: randomUUID(), name, email };
    await pool.query('insert into "user" (id, name, email) values ($1, $2, $3)', [person.id, name, email]);
    users.set(name, person);
    return person;
  }
  await store.prepareDemo(addPerson);
  const owner = users.get("Johnny");
  const nora = users.get("Nora");
  const sam = await addPerson("sam@example.test", "Sam");
  const { workspace, defaultChannelId: room } = await store.listChannels(owner.id);
  await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [workspace.id, sam.id]);
  await pool.query("insert into channel_members (channel_id, user_id) values ($1, $2)", [room, sam.id]);
  const addRole = async (name, handle) => (await pool.query(
    "insert into workspace_custom_roles (workspace_id, name, handle) values ($1, $2, $3) returning id", [workspace.id, name, handle],
  )).rows[0].id;
  const engineering = await addRole("Engineering", "engineering");
  const qa = await addRole("QA review", "qa");
  const assign = (role, user) => pool.query(
    "insert into workspace_custom_role_members (workspace_id, role_id, user_id) values ($1, $2, $3)", [workspace.id, role, user.id],
  );
  await assign(engineering, owner);
  await assign(engineering, nora);
  await assign(qa, nora);

  async function subscribe(user) {
    const ecdh = createECDH("prime256v1");
    await store.subscribePush(user.id, {
      endpoint: "https://fcm.googleapis.com/wp/" + randomUUID(),
      keys: { p256dh: ecdh.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    });
  }
  await subscribe(nora);
  await subscribe(sam);
  const pushed = async (message) => (await pool.query(
    `select subscription.user_id from mention_push_jobs as job
     join push_subscriptions as subscription on subscription.id = job.subscription_id where job.message_id = $1 order by subscription.user_id`,
    [message.id],
  )).rows.map(({ user_id }) => user_id);
  const markRead = (user, message, channel = room) => store.markRead(user, { through: message.sequence, threadId: null }, channel);
  const inbox = async (user, message) => (await store.activity(user.id)).mentions.filter(({ messageId }) => messageId === message.id);
  const send = (body, references) => ({ idempotencyKey: randomUUID(), body, threadId: null, references });

  assert.deepEqual((await store.messageReferenceChoices(owner.id, room)).roles, [
    { id: engineering, name: "Engineering", handle: "engineering", memberCount: 1 },
    { id: qa, name: "QA review", handle: "qa", memberCount: 1 },
  ]);
  const body = "🧪 @Nora @engineering @qa please check";
  const references = [mention("user", nora.id, "@Nora", body), mention("role", engineering, "@engineering", body), mention("role", qa, "@qa", body)];
  const draft = send(body, references);
  const original = await store.post(owner, draft, room);
  assert.deepEqual(original.references, references, "no role audience identifiers leak into the message response");
  assert.deepEqual(await pushed(original), [nora.id]);
  assert.equal((await inbox(nora, original)).length, 1);
  assert.equal((await inbox(owner, original)).length, 0);

  await assign(engineering, sam);
  await pool.query("update workspace_custom_roles set handle = 'engineers' where id = $1", [engineering]);
  assert.deepEqual(await store.post(owner, draft, room), original, "retries use the original audience after an assignment and handle change");
  assert.deepEqual(await inbox(sam, original), []);
  const revised = `Update: ${body} today`;
  const revisedRefs = [mention("user", nora.id, "@Nora", revised), mention("role", engineering, "@engineering", revised), mention("role", qa, "@qa", revised)];
  assert.deepEqual((await store.editMessage(owner, room, original.id, { body: revised, expectedVersion: 0, references: revisedRefs })).references, revisedRefs);
  assert.deepEqual(await inbox(sam, original), [], "moving an intact old chip does not acquire its current membership");
  const spoof = revised.replace("@engineering", "@unauthorize");
  await assert.rejects(store.editMessage(owner, room, original.id, { body: spoof, expectedVersion: 1, references: revisedRefs }), { statusCode: 422 });

  const privateRoom = await store.createChannel(owner.id, { name: "role-private", description: "", visibility: "private" });
  assert.equal((await store.messageReferenceChoices(owner.id, privateRoom.id)).roles, undefined);
  const roleBody = "@engineers: check this";
  const memberMention = mention("role", engineering, "@engineers", roleBody);
  await assert.rejects(store.post(owner, send(roleBody, [memberMention]), privateRoom.id), { statusCode: 422 });
  await store.setPrivateChannelMember(owner.id, privateRoom.id, nora.id, true);
  assert.equal((await store.messageReferenceChoices(owner.id, privateRoom.id)).roles.find(({ id }) => id === engineering).memberCount, 1);
  const restricted = await store.post(owner, send(roleBody, [memberMention]), privateRoom.id);
  assert.deepEqual(await pushed(restricted), [nora.id]);
  assert.equal((await inbox(nora, restricted)).length, 1);
  assert.deepEqual(await inbox(sam, restricted), []);
  await store.setPrivateChannelMember(owner.id, privateRoom.id, nora.id, false);
  assert.deepEqual(await inbox(nora, restricted), []);
  const dm = await store.openDirectMessage(owner.id, nora.id);
  const direct = await store.post(owner, send(roleBody, [memberMention]), dm.id);
  assert.deepEqual(await pushed(direct), [nora.id]);
  assert.deepEqual(await inbox(sam, direct), []);

  const oldText = "@Nora: already read";
  const old = await store.post(owner, send(oldText, [mention("user", nora.id, "@Nora", oldText)]), room);
  assert.deepEqual(await pushed(old), [nora.id]);
  await markRead(nora, old);
  await markRead(sam, old);
  await pool.query("delete from mention_push_jobs where message_id = $1", [old.id]);
  const edited = `${oldText}. @engineers: follow up`;
  const editedRefs = [mention("user", nora.id, "@Nora", edited), mention("role", engineering, "@engineers", edited)];
  await store.editMessage(owner, room, old.id, { body: edited, expectedVersion: 0, references: editedRefs });
  assert.deepEqual(await pushed(old), [sam.id], "only the new audience is notified");
  assert.equal((await inbox(nora, old))[0].unread, false);
  assert.equal((await inbox(sam, old))[0].unread, true, "adding a mention to an already-read message appears unread");
  await pool.query("update mention_push_jobs set run_after = now() + interval '1 minute' where message_id <> $1", [old.id]);
  const claim = await store.claimPush();
  assert.equal(claim?.message_id, old.id);
  assert.equal((await store.authorizedPush(claim))?.kind, "mention", "new edit mentions pass worker authorization even after a read");
  await store.markMentionRead(sam.id, old.id);
  assert.equal((await inbox(sam, old))[0].unread, false);
  assert.equal(await store.authorizedPush(claim), undefined, "reading the mention suppresses its pending push");
  await pool.query("delete from mention_push_jobs where message_id = $1", [old.id]);
  await store.editMessage(owner, room, old.id, { body: edited, expectedVersion: 1, references: [] });
  assert.deepEqual(await inbox(sam, old), []);
  await store.editMessage(owner, room, old.id, { body: edited, expectedVersion: 2, references: editedRefs });
  assert.deepEqual(await pushed(old), [], "removing and re-adding a mention does not notify again");
  assert.equal((await inbox(sam, old))[0].unread, false);

  const { token } = await store.createChannelShare(owner.id, room);
  const accessToken = randomUUID();
  await store.acceptChannelShare({ token, accessToken, peerId: randomUUID(), peerName: "Remote workspace" });
  const shared = await store.post(owner, send(roleBody, [memberMention]), room);
  assert.deepEqual((await pushed(shared)).sort(), [nora.id, sam.id].sort());
  const remoteView = await store.readSharedChannel(room, accessToken);
  const remoteMessage = remoteView.messages.find(({ id }) => id === shared.id);
  assert.equal(remoteMessage.body, roleBody);
  assert.equal(remoteMessage.references, undefined, "the remote instance receives the role text without local reference identities");

  await pool.query("update workspace_custom_roles set retired_at = now() where id = $1", [engineering]);
  await assert.rejects(store.post(owner, send(roleBody, [memberMention]), room), { statusCode: 422 });
  const afterRetire = await store.editMessage(owner, room, original.id, { body: revised + "!", expectedVersion: 1, references: revisedRefs });
  assert.deepEqual(afterRetire.references, revisedRefs);
  assert.equal((await inbox(nora, original)).length, 1, "retirement preserves historical mentions");
});
