import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";

const originSetting = process.env.ELDSTAD_GUEST_CHAT_TEST_URL;
const databaseSetting = process.env.ELDSTAD_GUEST_CHAT_TEST_DATABASE_URL;
const setupToken = process.env.ELDSTAD_GUEST_CHAT_TEST_SETUP_TOKEN;
const channelsPath = "/api/chat/channels";
const guestPath = "/api/guest";
const password = "Single-use guest test password";
const file = Buffer.from("%PDF-1.4\nDisposable test file\n%%EOF\n");

function loopback(value, protocols) {
  const url = new URL(value);
  assert.ok(protocols.includes(url.protocol));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Use a disposable loopback service.");
  return url;
}

test("a single-channel guest sees only eligible messages, replies, activity, searches and files", {
  skip: !(originSetting && databaseSetting && setupToken) && "Configure a fresh disposable guest-chat instance and PostgreSQL database.",
  timeout: 30_000,
}, async (t) => {
  const origin = loopback(originSetting, ["http:", "https:"]).origin;
  const database = loopback(databaseSetting, ["postgres:", "postgresql:"]);
  const requireServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
  const { Pool } = requireServer("pg");
  const { hashPassword } = await import(requireServer.resolve("better-auth/crypto"));
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());

  async function request(path, expected = 200, { method = "GET", body, cookie, headers } = {}) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    const binary = Buffer.isBuffer(body);
    const response = await fetch(url, { method, redirect: "error", signal: AbortSignal.timeout(7_000),
      headers: { Origin: origin, ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": binary ? "application/octet-stream" : "application/json" }), ...headers },
      body: body === undefined ? undefined : binary ? body : JSON.stringify(body),
    });
    assert.ok([expected].flat().includes(response.status), `${method} ${url.pathname} returned ${response.status}`);
    return response;
  }
  async function signIn(email) {
    const response = await request("/api/auth/sign-in/email", 200, { method: "POST", body: { email, password } });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    await response.body.cancel();
    return cookie;
  }
  async function denied(path, expected, options) {
    await (await request(path, expected, options)).body?.cancel();
  }
  async function json(path, expected, options) {
    return (await request(path, expected, options)).json();
  }

  const initial = await json("/api/session", 200);
  assert.equal(initial.setupRequired, true, "The test requires a fresh instance.");
  assert.equal((await pool.query("select count(*)::int as count from workspaces")).rows[0].count, 0);
  const ownerEmail = "owner@example.test";
  await denied("/api/workspace/setup", 201, { method: "POST", body: { token: setupToken, email: ownerEmail, password,
    name: "Workspace Owner", workspaceName: "Guest channel test" } });
  const owner = await signIn(ownerEmail);
  assert.equal((await pool.query('select count(*)::int as count from "user" where email = $1', [ownerEmail])).rows[0].count, 1);

  async function createChannel(name) {
    const { channel } = await json(channelsPath, 201, { method: "POST", cookie: owner, body: { name, visibility: "private" } });
    return channel.id;
  }
  const channelId = await createChannel("assigned-guest-channel");
  const otherChannel = await createChannel("unassigned-private-channel");
  const management = `${channelsPath}/${channelId}/guest-access`;
  const sharing = `${channelsPath}/${channelId}/share`;
  const pending = await json(management, 201, { method: "POST", cookie: owner, body: { email: "pending@example.test" } });
  assert.match(new URL(pending.url).hash, /^#eld_guest_/);
  await denied(sharing, 409, { method: "POST", cookie: owner });
  await denied(`${management}/invitations/${pending.invitation.id}`, 204, { method: "DELETE", cookie: owner });

  async function stageFile(id, name) {
    const attachmentId = randomUUID();
    await denied(`${channelsPath}/${id}/attachments/${attachmentId}`, 200, {
      method: "PUT", cookie: owner, body: file, headers: { "X-Eldstad-Filename": encodeURIComponent(name) },
    });
    return attachmentId;
  }
  async function memberPost(id, body, threadId = null, attachmentIds = []) {
    const result = await json(`/api/chat/messages?channelId=${id}`, 200, { method: "POST", cookie: owner,
      body: { body, threadId, attachmentIds, idempotencyKey: randomUUID() } });
    return result.message;
  }

  const preJoinFile = await stageFile(channelId, "historicalvault.pdf");
  const preJoin = await memberPost(channelId, "historicalvault", null, [preJoinFile]);
  const otherFile = await stageFile(otherChannel, "otherchannelvault.pdf");
  await memberPost(otherChannel, "otherchannelvault", null, [otherFile]);

  // Seed only the grant so this suite can focus on the conversation access boundary independently of email delivery.
  const guestId = randomUUID();
  const guestEmail = "guest@example.test";
  await pool.query('insert into "user" (id,name,email,"emailVerified") values ($1,$2,$3,true)', [guestId, "Scoped Guest", guestEmail]);
  await pool.query('insert into account (id,"userId","accountId","providerId",password) values ($1,$2,$2,$3,$4)',
    [randomUUID(), guestId, "credential", await hashPassword(password)]);
  await pool.query("insert into guest_channel_access (user_id,channel_id,joined_sequence,read_through) select $1,id,event_sequence,event_sequence from channels where id=$2",
    [guestId, channelId]);
  const guest = await signIn(guestEmail);
  assert.equal((await json("/api/session", 200, { cookie: guest })).user.guest, true);
  assert.equal((await json(guestPath + "/chat", 200, { cookie: guest })).readThrough, 0);
  const people = `${channelsPath}/${channelId}/people`;
  const initialRoster = await json(people, 200, { cookie: owner });
  assert.deepEqual(initialRoster.people.find(({ id }) => id === guestId), { id: guestId, name: "Scoped Guest", role: "guest" });
  assert.ok(!(await json(`${channelsPath}/${otherChannel}/people`, 200, { cookie: owner })).people.some(({ id }) => id === guestId));
  await denied(people, 403, { cookie: guest });

  const hiddenReplyFile = await stageFile(channelId, "restrictedreply.pdf");
  await memberPost(channelId, "restrictedreply", preJoin.id, [hiddenReplyFile]);
  const visibleFile = await stageFile(channelId, "firstvisible.pdf");
  const visible = await memberPost(channelId, "Guest-visible conversation", null, [visibleFile]);
  const pin = (messageId) => `${channelsPath}/${channelId}/messages/${messageId}/pin`;
  await denied(pin(preJoin.id), 204, { method: "PUT", cookie: owner, body: { pinned: true } });
  await denied(pin(visible.id), 403, { method: "PUT", cookie: guest, body: { pinned: true } });
  await denied(pin(visible.id), 204, { method: "PUT", cookie: owner, body: { pinned: true } });

  const snapshot = await json(guestPath + "/chat", 200, { cookie: guest });
  assert.equal(snapshot.channel.id, channelId);
  assert.deepEqual(snapshot.messages.map(({ id }) => id), [visible.id]);
  assert.deepEqual(snapshot.activity.map(({ id }) => id), [visible.id]);
  const [first] = snapshot.messages;
  assert.ok(first.sequence > 0 && first.sequence < visible.sequence, "Wire sequence starts at the guest's join cutoff.");
  assert.equal(first.pinnedAt, undefined);
  assert.deepEqual(first.attachments.map(({ id }) => id), [visibleFile]);

  for (const term of ["historicalvault", "restrictedreply", "otherchannelvault"]) {
    assert.deepEqual((await json(`${guestPath}/search?q=${term}`, 200, { cookie: guest })).messages, []);
  }
  assert.deepEqual((await json(`${guestPath}/search?q=firstvisible`, 200, { cookie: guest })).messages.map(({ id }) => id), [visible.id]);
  for (const id of [preJoinFile, hiddenReplyFile, otherFile]) await denied(`${guestPath}/files/${id}`, 404, { cookie: guest });
  const downloaded = await request(`${guestPath}/files/${visibleFile}`, 200, { cookie: guest });
  assert.match(downloaded.headers.get("content-disposition"), /^attachment\b/);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), file);
  await denied(`${guestPath}/files/${visibleFile}/preview`, 404, { cookie: guest });
  for (const path of [`/api/chat?channelId=${channelId}`, "/api/workspace/members", `${channelsPath}/${channelId}/attachments/${visibleFile}`]) {
    await denied(path, [401, 403, 404], { cookie: guest });
  }
  await denied(guestPath + "/chat", [401, 403, 404], { cookie: owner });
  await denied(sharing, 409, { method: "POST", cookie: owner });

  await json(`${channelsPath}/${channelId}`, 200, { method: "PATCH", cookie: owner, body: {
    name: "assigned-guest-channel", description: "Announcements for guests", postingPolicy: "moderators",
  } });
  assert.equal((await json(guestPath + "/chat", 200, { cookie: guest })).channel.canPost, false);
  await denied(guestPath + "/messages", 403, { method: "POST", cookie: guest, body: {
    body: "A guest cannot start a conversation in this channel.", threadId: null, idempotencyKey: randomUUID(),
  } });
  const reply = { body: "A guest reply", threadId: visible.id, idempotencyKey: randomUUID() };
  await denied(guestPath + "/messages", 404, { method: "POST", cookie: guest, body: { ...reply, threadId: preJoin.id } });
  const sent = await json(guestPath + "/messages", 201, { method: "POST", cookie: guest, body: reply });
  assert.equal(sent.author.guest, true);
  assert.deepEqual(await json(guestPath + "/messages", 201, { method: "POST", cookie: guest, body: reply }), sent);
  await denied(guestPath + "/messages", 409, { method: "POST", cookie: guest, body: { ...reply, body: "Different payload" } });
  await denied(guestPath + "/read", 204, { method: "POST", cookie: guest, body: { through: Number.MAX_SAFE_INTEGER } });
  const read = await json(guestPath + "/chat", 200, { cookie: guest });
  assert.equal(read.readThrough, sent.sequence);
  assert.deepEqual(read.activity, []);

  await denied(`${management}/members/${guestId}`, 204, { method: "DELETE", cookie: owner });
  assert.ok(!(await json(people, 200, { cookie: owner })).people.some(({ id }) => id === guestId));
  for (const path of [guestPath + "/chat", `${guestPath}/files/${visibleFile}`, `${guestPath}/search?q=visible`]) {
    await denied(path, [401, 404], { cookie: guest });
  }
  const member = await json(`/api/chat?channelId=${channelId}`, 200, { cookie: owner });
  assert.equal(member.messages.find(({ id }) => id === sent.id).author.guest, true);
  assert.ok(member.messages.find(({ id }) => id === visible.id).pinnedAt);
});
