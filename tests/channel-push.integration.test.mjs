import assert from "node:assert/strict";
import { createDecipheriv, createPublicKey, diffieHellman, hkdfSync, createECDH, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { connect, migrate } from "../apps/server/dist/store.js";
import { deliverNextPush } from "../apps/server/dist/web-push.js";
import { registerIncomingWebhooks, webhookUrl } from "../apps/server/dist/webhooks.js";

const databaseUrl = process.env.ELDSTAD_CHANNEL_PUSH_TEST_DATABASE_URL;
const requireServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
const fastify = requireServer("fastify");
const origin = "https://workspace.example";

test("Chat notifications through Web Push, direct APNs and Dash", {
  skip: !databaseUrl && "Set ELDSTAD_CHANNEL_PUSH_TEST_DATABASE_URL to a fresh disposable loopback PostgreSQL database.",
}, async (t) => {
  const database = new URL(databaseUrl);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) && database.port);
  const { pool, store } = connect(databaseUrl, undefined, true, true);
  t.after(() => store.close());
  const { rows: [schema] } = await pool.query("select to_regclass('public.installation') as installation");
  assert.equal(schema.installation, null, "use an empty database");
  await migrate(pool);
  const users = new Map();
  await store.prepareDemo(async (email, name) => {
    const user = { id: randomUUID(), email, name };
    await pool.query('insert into "user" (id, name, email) values ($1, $2, $3)', [user.id, name, email]);
    users.set(name, user);
    return user;
  });
  const author = users.get("Johnny");
  const recipient = users.get("Nora");
  const room = await store.createChannel(author.id, { name: "test-channel-push", visibility: "private", description: "" });
  await store.setPrivateChannelMember(author.id, room.id, recipient.id, true);

  const sessionId = randomUUID();
  await pool.query(
    `insert into "session" (id, "userId", token, "expiresAt") values ($1, $2, $3, now() + interval '1 hour')`,
    [sessionId, recipient.id, randomUUID()],
  );
  const browser = {
    endpoint: "https://fcm.googleapis.com/wp/channel-push-fixture",
    keys: { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
  await store.subscribePush(recipient.id, browser);
  const token = randomBytes(32).toString("hex");
  const keys = generateKeyPairSync("x25519");
  const previewKey = keys.publicKey.export({ format: "jwk" }).x;
  await store.subscribeNativePush(recipient.id, sessionId, { installationId: randomUUID(), token, previewKey });
  const { rows: [{ instance_id: instanceId }] } = await pool.query(
    `insert into workspace_push_relays (workspace_id, workspace_origin, relay_origin, credential, state)
     select workspace_id, $2, 'https://dash.eldstad.cloud', 'fixture-credential', 'connected'
     from channels where id = $1 returning instance_id`, [room.id, origin],
  );
  const workspaceId = randomUUID();
  const registrationId = randomUUID();
  await pool.query(
    `insert into native_push_subscriptions (user_id, session_id, installation_id,
       relay_instance_id, relay_registration_id, relay_workspace_id, preview_key)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [recipient.id, sessionId, randomUUID(), instanceId, registrationId, workspaceId, Buffer.from(previewKey, "base64url")],
  );

  const app = fastify();
  t.after(() => app.close());
  registerIncomingWebhooks(app, store);
  const { url } = webhookUrl(origin, await store.createWebhook(author.id, "Build alerts", room.id));
  const webhook = (payload, key, query = "") =>
    app.inject({ method: "POST", url: new URL(url).pathname + query, payload, headers: { "idempotency-key": key } });
  const plain = { body: "A private update from the team." };
  const mention = { body: "@Nora please check this.", references: [{ kind: "user", id: recipient.id, start: 0, end: 5 }] };
  const post = (message = plain, threadId = null, channelId = room.id, sender = author) =>
    store.post(sender, { ...message, threadId, idempotencyKey: randomUUID() }, channelId);
  const setMode = (mode) => store.setChannelPushMode(recipient.id, room.id, mode);

  const attempts = [];
  const signal = new AbortController().signal;
  async function drain() {
    attempts.length = 0;
    while (await deliverNextPush(store,
      async (device, payload) => {
        attempts.push({ transport: "web", device, payload: JSON.parse(payload) });
        return "done";
      }, origin, signal,
      async (device, payload) => {
        attempts.push({ transport: "apns", device, payload: JSON.parse(payload) });
        return "done";
      }, {
        deliver: async (target, payload) => {
          attempts.push({ transport: "dash", target, payload });
          return "done";
        },
      })) {
      assert.ok(attempts.length <= 3, "at most one alert reaches each enrolled device");
    }
    return Object.fromEntries(attempts.map(({ transport, ...attempt }) => [transport, attempt]));
  }

  function decrypt({ ephemeralKey, box }, destination, reference, version) {
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x: ephemeralKey } });
    const shared = diffieHellman({ privateKey: keys.privateKey, publicKey });
    const key = hkdfSync("sha256", shared, "", "eldstad-notification-preview-v" + version, 32);
    const bytes = Buffer.from(box, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(destination + "\n" + reference));
    cipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
  }

  function checkPreviews({ apns, dash }, messageId, expected) {
    assert.equal(apns.payload.path, "/messages/" + messageId);
    assert.equal(dash.payload.kind, "channel");
    assert.doesNotMatch(JSON.stringify({ apns, dash }), /Johnny|test-channel-push|private update|@Nora|Build /);
    for (const preview of [
      decrypt(apns.payload.preview, origin, apns.payload.path, 1),
      decrypt(dash.payload.preview, workspaceId, dash.payload.reference, 2),
    ]) assert.deepEqual(preview, expected);
  }

  async function expectChannelAlert(messageId, mentioned = false) {
    const { web, apns, dash } = await drain();
    assert.deepEqual(attempts.map(({ transport }) => transport).sort(), ["apns", "dash", "web"]);
    const path = "/messages/" + messageId;
    const alertText = mentioned ? "You were mentioned." : "You have a new channel message.";
    assert.deepEqual(web.device, browser);
    assert.equal(web.payload.kind, mentioned ? undefined : "channel");
    assert.equal(web.payload.notification.body, alertText);
    assert.equal(web.payload.notification.navigate, origin + path);
    assert.equal(apns.device, token);
    const { preview: directPreview, readReference, ...applePayload } = apns.payload;
    assert.match(readReference, /^[\da-f-]{36}$/u);
    assert.ok(directPreview);
    assert.deepEqual(applePayload, {
      aps: { alert: { title: "Eldstad", body: mentioned ? alertText : "You have a new message." }, sound: "default", "mutable-content": 1 },
      origin, path,
    });
    assert.equal(dash.target, instanceId);
    const { expiresAt, reference, preview: relayPreview, ...relayPayload } = dash.payload;
    assert.ok(Date.parse(expiresAt) > Date.now());
    assert.ok(relayPreview);
    assert.doesNotMatch(JSON.stringify({ apns, dash }), /Johnny|test-channel-push|private update|@Nora|Build /);
    assert.deepEqual(decrypt(directPreview, origin, path, 1), decrypt(relayPreview, workspaceId, reference, 2));
    assert.deepEqual(relayPayload, { registrationId, eventId: reference, ...(mentioned ? {} : { kind: "channel" }) });
    assert.notEqual(readReference, reference, "native destinations are distinct per device");
    const { rows } = await pool.query(
      "select channel_id, message_id, user_id from workspace_push_relay_destinations where reference in ($1, $2)", [reference, readReference],
    );
    const expectedDestination = { channel_id: room.id, message_id: messageId, user_id: recipient.id };
    assert.deepEqual(rows, [expectedDestination, expectedDestination]);
    return [readReference, reference].sort();
  }

  const root = await post();
  assert.deepEqual(await drain(), {}, "default mode skips an ordinary post");
  await store.setThreadFollow(recipient.id, root.id, true);
  await store.setPushPreferences(recipient.id, { followedThreads: true });
  const followed = await post(plain, root.id);
  const followedReply = await drain();
  checkPreviews(followedReply, followed.id, { title: "Johnny · #test-channel-push", body: plain.body });
  assert.equal(followedReply.web.payload.kind, "thread");

  const setDefault = (defaultChannelMode) => store.setPushPreferences(recipient.id, { defaultChannelMode });
  await t.test("inherited defaults apply at enqueue and delivery across Web Push, APNs and Dash", async () => {
    await expectChannelAlert((await post(mention)).id, true);
    await post(plain, root.id);
    await setDefault("all");
    const pending = await drain();
    assert.deepEqual(Object.keys(pending).sort(), ["apns", "dash", "web"], "changing defaults does not promote a queued thread alert");
    assert.equal(pending.web.payload.kind, "thread");
    assert.equal(await store.getChannelPushMode(recipient.id, room.id), "default");
    assert.equal((await store.getPushPreferences(author.id)).defaultChannelMode, null);
    await expectChannelAlert((await post()).id);
    await expectChannelAlert((await post(plain, root.id)).id);
    const hook = await webhook({ content: "Build complete." }, randomUUID(), "?wait=true");
    assert.equal(hook.statusCode, 200);
    await expectChannelAlert(hook.json().id);

    await post();
    await setDefault("mentions");
    assert.deepEqual(await drain(), {}, "queued ordinary alerts recheck the default");
    await post(plain, root.id);
    assert.equal((await webhook({ text: "Build complete." }, randomUUID())).statusCode, 200);
    assert.deepEqual(await drain(), {}, "Mentions only excludes followed replies and webhooks");
    await expectChannelAlert((await post(mention)).id, true);
    await post(mention);
    await setDefault("muted");
    assert.deepEqual(await drain(), {}, "queued mentions recheck the default");
    const silent = await post(mention);
    await post(plain, root.id);
    assert.ok((await store.activity(recipient.id)).mentions.some(({ messageId, unread }) => messageId === silent.id && unread));
    await setDefault("all");
    assert.deepEqual(await drain(), {}, "unmuting does not replay missed mentions or followed replies");

    await setMode("muted");
    await post(mention);
    assert.deepEqual(await drain(), {}, "explicit mute wins over All messages");
    await setMode("mentions");
    await post();
    assert.deepEqual(await drain(), {}, "explicit Mentions only wins over All messages");
    await setDefault("muted");
    await expectChannelAlert((await post(mention)).id, true);
    await setMode("all");
    await expectChannelAlert((await post()).id);
    await setMode("default");
    await post(mention);
    assert.deepEqual(await drain(), {}, "Use my defaults restores the inherited mute");
    await setDefault(null);
    assert.deepEqual(await store.getPushPreferences(recipient.id), { defaultChannelMode: null, followedThreads: true });
    await post(plain, root.id);
    const restored = await drain();
    assert.deepEqual(Object.keys(restored).sort(), ["apns", "dash", "web"]);
    assert.equal(restored.web.payload.kind, "thread");
  });

  await setMode("all");
  assert.deepEqual(await drain(), {}, "changing preference does not replay old posts");
  const ordinary = await post();
  const ordinaryRefs = await expectChannelAlert(ordinary.id);
  const readReferences = (references) => store.readNativePushReferences(recipient.id, references);
  assert.deepEqual(await readReferences(ordinaryRefs), []);
  await store.markRead(recipient, { threadId: null, through: ordinary.sequence }, room.id);
  assert.deepEqual(await readReferences(ordinaryRefs), ordinaryRefs);
  await store.editMessage(author, room.id, ordinary.id, { ...mention, expectedVersion: 0 });
  assert.deepEqual(await drain(), {}, "adding a mention to an already delivered message does not send another alert");
  assert.deepEqual(await readReferences(ordinaryRefs), [], "an unread mention edit overrides the previous timeline receipt");
  await store.markMentionRead(recipient.id, ordinary.id);
  assert.deepEqual(await readReferences(ordinaryRefs), ordinaryRefs);
  const reply = await post(plain, root.id);
  const replyRefs = await expectChannelAlert(reply.id);
  const ownMessage = await post(plain, null, room.id, recipient);
  await store.markRead(recipient, { threadId: null, through: ownMessage.sequence }, room.id);
  assert.deepEqual(await readReferences(replyRefs), [], "a later channel receipt does not read the thread reply");
  await store.markRead(recipient, { threadId: root.id, through: reply.sequence }, room.id);
  assert.deepEqual(await readReferences(replyRefs), replyRefs);
  await expectChannelAlert((await post(mention, root.id)).id, true);
  await post(plain, null, room.id, recipient);
  assert.deepEqual(await drain(), {}, "an author does not receive their own ordinary alert");

  const slack = { text: "Build update for @Nora <!channel>." };
  const slackKey = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await webhook(slack, slackKey);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, "ok");
  }
  const { rows: [slackPost] } = await pool.query("select id from messages where webhook_id is not null and webhook_delivery_key = $1", [slackKey]);
  await expectChannelAlert(slackPost.id);
  const discord = await webhook({ content: "Build update <@1234>." }, randomUUID(), "?wait=true");
  assert.equal(discord.statusCode, 200);
  await expectChannelAlert(discord.json().id);

  const read = await post(plain, root.id);
  await store.markRead(recipient, { threadId: root.id, through: read.sequence }, room.id);
  assert.deepEqual(await drain(), {}, "reading a reply suppresses its queued alerts");
  const acknowledged = await post(mention);
  await store.markMentionRead(recipient.id, acknowledged.id);
  assert.deepEqual(await drain(), {}, "an acknowledged mention does not fall back to an ordinary alert");
  const deleted = await post();
  await store.deleteMessage(author.id, room.id, deleted.id);
  assert.deepEqual(await drain(), {}, "deleting a post drops its pending alerts");
  await post();
  await setMode("mentions");
  assert.deepEqual(await drain(), {}, "turning off All messages suppresses an ordinary alert already queued");
  assert.equal((await webhook(slack, randomUUID())).statusCode, 200);
  await post(plain, root.id);
  assert.deepEqual(await drain(), {}, "Mentions only skips incoming webhooks and followed replies");
  await expectChannelAlert((await post(mention)).id, true);
  await post(mention);
  await setMode("muted");
  assert.deepEqual(await drain(), {}, "muting suppresses a mention already queued");

  await setDefault("muted");
  const direct = await store.openDirectMessage(author.id, recipient.id);
  const dmMessage = await post(mention, null, direct.id);
  const dm = await drain();
  checkPreviews(dm, dmMessage.id, { title: "Johnny", body: mention.body });
  assert.equal(dm.web.payload.kind, "direct");

  await t.test("native-only workspaces recheck follows, device keys and signed-in sessions", async () => {
    const native = connect(databaseUrl, undefined, false, true);
    t.after(() => native.store.close());
    const send = (channelId, threadId = null, message = plain) =>
      native.store.post(author, { ...message, threadId, idempotencyKey: randomUUID() }, channelId);
    await setMode("default");
    await setDefault(null);
    await send(room.id, root.id);
    await store.setThreadFollow(recipient.id, root.id, false);
    assert.deepEqual(await drain(), {});
    await store.setThreadFollow(recipient.id, root.id, true);
    await send(room.id, root.id);
    await store.setPushPreferences(recipient.id, { followedThreads: false });
    assert.deepEqual(await drain(), {});
    await store.setPushPreferences(recipient.id, { followedThreads: true });
    const third = randomUUID();
    await pool.query('insert into "user" (id, name, email) values ($1, $2, $3)', [third, "Alex", "alex@example.test"]);
    await pool.query("insert into workspace_members (workspace_id, user_id, role) select workspace_id, $1, 'member' from channels where id = $2",
      [third, room.id]);
    const group = await store.openDirectMessage(author.id, [recipient.id, third]);
    for (const [channelId, threadId] of [[direct.id, null], [group.id, null], [room.id, root.id]]) {
      const sent = await send(channelId, threadId);
      const alerts = await drain();
      assert.equal(alerts.web, undefined);
      checkPreviews(alerts, sent.id, { title: channelId === room.id ? "Johnny · #test-channel-push" : "Johnny", body: plain.body });
      const { rows } = await pool.query("select message_id from workspace_push_relay_destinations where reference = $1",
        [alerts.dash.payload.reference]);
      assert.deepEqual(rows, [{ message_id: sent.id }]);
    }

    // One older client has no preview key. The other opts out while a job is pending.
    await pool.query("update native_push_subscriptions set preview_key = null where token = $1", [token]);
    await send(direct.id);
    const mixed = await drain();
    assert.equal(mixed.apns.payload.preview, undefined);
    assert.ok(mixed.dash.payload.preview);
    await send(room.id, root.id);
    await pool.query("update native_push_subscriptions set preview_key = null where relay_registration_id = $1", [registrationId]);
    async function expectGeneric() {
      const { apns, dash } = await drain();
      assert.equal(apns.payload.preview, undefined);
      assert.equal(dash.payload.preview, undefined);
      assert.doesNotMatch(JSON.stringify({ apns, dash }), /Johnny|test-channel-push|private update|@Nora/);
    }
    await expectGeneric();
    await send(direct.id);
    await expectGeneric();
    await send(room.id, null, mention);
    await expectGeneric();
    await setMode("all");
    await send(room.id);
    await expectGeneric();
    await send(direct.id);
    await pool.query('update "session" set "expiresAt" = now() where id = $1', [sessionId]);
    assert.deepEqual(await drain(), {});
    await pool.query(`update "session" set "expiresAt" = now() + interval '1 hour' where id = $1`, [sessionId]);
  });

  await setMode("all");
  await store.deleteMessage(author.id, room.id, ordinary.id);
  assert.deepEqual(await readReferences(ordinaryRefs), [], "a deleted target cannot prove a delivered alert was read");
  assert.deepEqual(await readReferences(replyRefs), replyRefs);
  await post();
  await store.setPrivateChannelMember(author.id, room.id, recipient.id, false);
  assert.deepEqual(await drain(), {}, "losing channel access suppresses pending ordinary channel alerts");
  assert.deepEqual(await readReferences(replyRefs), [], "a read receipt cannot confirm an alert after channel access was revoked");

  await t.test("a member's default stays with the workspace when active membership changes", async () => {
    const { rows: [other] } = await pool.query(
      "insert into workspaces (installation_id, slug, name) select id, 'other', 'Other' from installation returning id",
    );
    await pool.query("insert into workspace_members (workspace_id, user_id, role, revoked_at) values ($1, $2, 'member', now())",
      [other.id, recipient.id]);
    await setDefault("all");
    const activate = (id) => pool.query(
      "update workspace_members set revoked_at = case when workspace_id = $1 then null else now() end where user_id = $2",
      [id, recipient.id],
    );
    await pool.query("update workspace_members set revoked_at = null where user_id = $1", [recipient.id]);
    await assert.rejects(setDefault("muted"), { statusCode: 404 }, "an ambiguous membership cannot update both workspaces");
    await activate(other.id);
    assert.equal((await store.getPushPreferences(recipient.id)).defaultChannelMode, null);
    await setDefault("mentions");
    const { rows: [home] } = await pool.query("select workspace_id from channels where id = $1", [room.id]);
    await activate(home.workspace_id);
    assert.equal((await store.getPushPreferences(recipient.id)).defaultChannelMode, "all");
  });
});
