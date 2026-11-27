import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const draftPath = "/api/chat/drafts";
const channelPath = "/api/chat/channels";
const update = (scope, expectedRevision, content, cookie) => ({ method: "PUT", body: { scope, expectedRevision, content }, cookie });
const write = (scope, expectedRevision, content, cookie) => json(draftPath, update(scope, expectedRevision, content, cookie));
const drafts = async (cookie) => (await json(draftPath, { cookie })).drafts;
const find = async (scope, cookie) => (await drafts(cookie)).find((draft) => draft.scope === scope);
const local = (channelId, threadId = "") => `local:${channelId}:${threadId}`;

async function createRoom(cookie, visibility = "workspace") {
  const name = `drafts-${randomUUID().slice(0, 8)}`;
  const { channel } = await json(channelPath, { method: "POST", cookie, body: { name, visibility } }, 201);
  return channel;
}

test("a composer draft is private to its account and concurrent edits require the current revision", async () => {
  const [owner, teammate] = await signInDemo();
  const room = await createRoom(owner);
  const scope = local(room.id);
  const { user } = await json("/api/session", { cookie: teammate });
  const first = { text: ` @${user.name} **release notes**\n`, references: [{ kind: "user", id: user.id, start: 1, end: 2 + user.name.length }] };
  const second = { text: "A different edit" };
  assert.equal((await request(draftPath)).status, 401);
  assert.equal((await request(draftPath, update(scope, 0, first))).status, 401);
  const initial = await request(draftPath, { cookie: owner });
  assert.match(initial.headers.get("cache-control"), /no-store/);
  assert.ok(!(await initial.json()).drafts.some((record) => record.scope === scope));

  const saved = { scope, revision: 1, content: first };
  assert.deepEqual(await write(scope, 0, first, owner), { draft: saved });
  assert.deepEqual(await find(scope, owner), saved);
  assert.equal(await find(scope, teammate), undefined);
  assert.deepEqual(await write(scope, 0, second, teammate), { draft: { scope, revision: 1, content: second } });

  const attempts = await Promise.all([write(scope, 1, { text: "Desktop update" }, owner), write(scope, 1, { text: "Phone update" }, owner)]);
  assert.equal(attempts.filter(({ conflict }) => conflict).length, 1);
  assert.equal(attempts[0].draft.revision, 2);
  assert.deepEqual(attempts[0].draft, attempts[1].draft);
  assert.deepEqual(await write(scope, 1, null, owner), { conflict: true, draft: attempts[0].draft });
  const cleared = { scope, revision: 3, content: null };
  assert.deepEqual(await write(scope, 2, null, owner), { draft: cleared });
  assert.deepEqual(await write(scope, 0, first, owner), { conflict: true, draft: cleared });
  assert.deepEqual(await find(scope, owner), cleared);
  assert.deepEqual(await find(scope, teammate), { scope, revision: 1, content: second });
});

test("drafts follow access to private channels, thread roots, archived channels, and DMs", async () => {
  const [owner, teammate] = await signInDemo();
  const { user } = await json("/api/session", { cookie: teammate });
  const room = await createRoom(owner, "private");
  const url = `${channelPath}/${room.id}`;
  const membership = `${url}/members/${user.id}`;
  const send = async (body, threadId = null) => (await json(`/api/chat/messages?channelId=${room.id}`, {
    method: "POST", cookie: owner, body: { body, threadId, idempotencyKey: randomUUID() },
  })).message;
  const root = await send("Thread root");
  const reply = await send("Published reply", root.id);
  const emptyRoot = await send("Thread without replies");
  const thread = local(room.id, root.id);
  const channel = local(room.id);
  const text = { text: "Draft reply" };
  const status = async (scope, revision, content, cookie) => (await request(draftPath, update(scope, revision, content, cookie))).status;

  assert.equal(await status(thread, 0, text, teammate), 404);
  assert.equal(await status(local(room.id, reply.id), 0, text, owner), 404);
  assert.equal(await status(local(room.id, randomUUID()), 0, text, owner), 404);
  assert.equal(await status(`shared:${room.id}:`, 0, text, owner), 404);
  assert.equal(await status(channel, 0, { text: "abc", references: [{ kind: "channel", id: room.id, start: 0, end: 4 }] }, owner), 400);
  assert.equal(await status(channel, 0, { text: "   " }, owner), 400);
  assert.equal(await status(channel, 0, { text: "😀".repeat(2001) }, owner), 400);

  assert.equal((await request(membership, { method: "PUT", cookie: owner })).status, 204);
  assert.deepEqual(await write(thread, 0, text, teammate), { draft: { scope: thread, revision: 1, content: text } });
  assert.equal(await find(thread, owner), undefined);
  await write(channel, 0, { text: "Draft channel post" }, owner);
  const removedThread = local(room.id, emptyRoot.id);
  await write(removedThread, 0, text, owner);
  assert.equal((await request(`${url}/messages/${emptyRoot.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal(await find(removedThread, owner), undefined);
  assert.equal(await status(removedThread, 1, text, owner), 404);
  assert.equal((await request(membership, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal(await find(thread, teammate), undefined);
  assert.equal(await status(thread, 1, text, teammate), 404);

  await json(`${url}/archive`, { method: "PATCH", cookie: owner, body: { archived: true } });
  assert.equal(await find(channel, owner), undefined);
  assert.equal(await status(channel, 1, text, owner), 404);

  const { channel: dm } = await json("/api/chat/direct-messages", { method: "POST", cookie: owner, body: { userId: user.id } });
  const direct = local(dm.id);
  const before = await find(direct, owner);
  const saved = await write(direct, before?.revision ?? 0, text, owner);
  assert.deepEqual(await find(direct, owner), saved.draft);
  assert.equal(await find(direct, teammate), undefined);
  await write(direct, saved.draft.revision, null, owner);
});

const sharedDraftDatabase = process.env.ELDSTAD_COMPOSER_DRAFT_TEST_DATABASE_URL;

test("a shared draft remains on the joined channel owner's workspace and follows revocation", {
  skip: !sharedDraftDatabase && "Set ELDSTAD_COMPOSER_DRAFT_TEST_DATABASE_URL to the disposable demo database.",
}, async (t) => {
  const destination = new URL(sharedDraftDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(destination.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(destination.hostname),
    "use a disposable loopback database");
  const [owner, teammate] = await signInDemo();
  const { user } = await json("/api/session", { cookie: owner });
  const { connect } = await import("../apps/server/dist/store.js");
  const { pool, store } = connect(destination.href);
  t.after(() => store.close());
  const { rows: [workspace] } = await pool.query(
    "select workspace.id from workspaces as workspace join workspace_members as m on m.workspace_id = workspace.id where workspace.demo and m.user_id = $1 and m.role = 'owner'", [user.id]);
  assert.ok(workspace, "this test creates a fixture only in the local demo workspace");
  const joined = randomUUID();
  await pool.query(`insert into joined_channels (id, workspace_id, owner_id, home_origin, home_channel_id, invite_digest, name, description, home_workspace_name)
    values ($1, $2, $3, 'https://example.invalid', $4, $5, 'drafts-test', 'Draft fixture', 'Test peer')`, [joined, workspace.id, user.id, randomUUID(), randomUUID()]);
  try {
    const shared = `shared:${joined}:${randomUUID()}`;
    const saved = { scope: shared, revision: 1, content: { text: "**Shared** draft" } };
    assert.deepEqual(await write(shared, 0, saved.content, owner), { draft: saved });
    assert.deepEqual(await find(shared, owner), saved);
    assert.equal(await find(shared, teammate), undefined);
    assert.equal((await request(draftPath, update(shared, 0, saved.content, teammate))).status, 404);
    await pool.query("update joined_channels set revoked_at = clock_timestamp() where id = $1", [joined]);
    assert.equal(await find(shared, owner), undefined);
    assert.equal((await request(draftPath, update(shared, 1, null, owner))).status, 404);
  } finally {
    await pool.query("delete from joined_channels where id = $1", [joined]);
  }
});
