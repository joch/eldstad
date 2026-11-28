import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channel = (id) => `${chat}/channels/${id}`;
const message = (channelId, messageId) => `${channel(channelId)}/messages/${messageId}`;
const scoped = (path, channelId, params = {}) => `${path}?${new URLSearchParams({ channelId, ...params })}`;
const ids = (messages) => messages.map(({ id }) => id);

function history(cookie, channelId, params) {
  return json(scoped(`${chat}/history`, channelId, params), { cookie });
}

function thread(cookie, channelId, threadId, params) {
  return json(scoped(`${chat}/thread`, channelId, { threadId, ...params }), { cookie });
}

function changes(cookie, channelId, after) {
  return json(scoped(`${chat}/changes`, channelId, { after }), { cookie });
}

async function createChannel(cookie, visibility) {
  const { channel: created } = await json(`${chat}/channels`, {
    method: "POST", cookie, body: { name: `history-${randomUUID().slice(0, 12)}`, visibility },
  }, 201);
  return created.id;
}

async function send(cookie, channelId, body, threadId = null) {
  return (await json(scoped(`${chat}/messages`, channelId), {
    method: "POST", cookie, body: { idempotencyKey: randomUUID(), body, threadId },
  })).message;
}

test("channel and thread history page in sequence order and open old replies by link", async () => {
  const [owner, member] = await signInDemo();
  const channelId = await createChannel(owner, "workspace");
  const roots = [];
  const replies = [];
  for (let index = 0; index < 53; index++) roots.push(await send(owner, channelId, `Channel post ${index + 1}`));
  for (let index = 0; index < 53; index++) replies.push(await send(owner, channelId, `Thread reply ${index + 1}`, roots[0].id));

  const latest = await history(member, channelId);
  assert.equal(latest.channel.id, channelId);
  assert.equal(latest.cursor, replies.at(-1).sequence);
  assert.deepEqual(ids(latest.page.messages), ids(roots.slice(3)));
  assert.equal(latest.page.before, roots[3].sequence);
  assert.equal(latest.page.after, undefined);
  assert.equal((await request(scoped(`${chat}/history`, channelId, { before: 5, after: 1 }), { cookie: member })).status, 400);
  assert.equal((await request(scoped(`${chat}/history`, channelId, { targetKind: "messages" }), { cookie: member })).status, 400);
  assert.equal((await request(scoped(`${chat}/changes`, channelId, { after: "9007199254740992" }), { cookie: member })).status, 400);

  const older = await history(member, channelId, { before: latest.page.before });
  assert.deepEqual(ids(older.page.messages), ids(roots.slice(0, 3)));
  assert.equal(older.page.before, undefined);
  assert.equal(older.page.after, roots[2].sequence);
  assert.deepEqual(ids((await history(member, channelId, { after: older.page.after })).page.messages), ids(latest.page.messages));
  assert.equal(older.threads[roots[0].id].replyCount, 53);
  assert.equal(older.threads[roots[0].id].unreadCount, 53);

  const latestReplies = await thread(member, channelId, roots[0].id);
  assert.deepEqual(ids(latestReplies.page.messages), ids(replies.slice(3)));
  assert.equal(latestReplies.page.before, replies[3].sequence);
  const olderReplies = await thread(member, channelId, roots[0].id, { before: latestReplies.page.before });
  assert.deepEqual(ids(olderReplies.page.messages), ids(replies.slice(0, 3)));
  assert.deepEqual(ids((await thread(member, channelId, roots[0].id, { after: olderReplies.page.after })).page.messages), ids(latestReplies.page.messages));

  const linked = await history(member, channelId, { targetKind: "messages", targetId: replies[0].id });
  assert.ok(linked.page.messages.some(({ id }) => id === roots[0].id));
  assert.equal(linked.thread.root.id, roots[0].id);
  assert.ok(linked.thread.page.messages.some(({ id }) => id === replies[0].id));
  assert.ok(linked.thread.page.messages.length <= 50);
  const linkedThread = await history(member, channelId, { targetKind: "threads", targetId: roots[0].id });
  assert.deepEqual(ids(linkedThread.thread.page.messages), ids(latestReplies.page.messages));

  const legacy = await json(scoped(chat, channelId), { cookie: member });
  assert.deepEqual(ids(legacy.messages), ids([...roots, ...replies]));
});

test("incremental chat updates keep read state private and remove a deleted thread after its last reply", async () => {
  const [owner, member] = await signInDemo();
  const channelId = await createChannel(owner, "private");
  const { channel: home, user } = await json(chat, { cookie: member });
  const grant = `${channel(channelId)}/members/${user.id}`;
  const root = await send(owner, channelId, "Original thread");
  const unaffected = await send(owner, channelId, "Message that should be omitted from a delta");

  for (const path of [
    scoped(`${chat}/history`, channelId), scoped(`${chat}/thread`, channelId, { threadId: root.id }),
    scoped(`${chat}/changes`, channelId, { after: 0 }), scoped(`${chat}/pins`, channelId),
  ]) {
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, { cookie: member })).status, 404);
  }
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);
  assert.equal((await request(scoped(`${chat}/history`, home.id, { targetKind: "messages", targetId: root.id }), { cookie: owner })).status, 404);
  const before = await history(member, channelId);

  const reply = await send(member, channelId, "New reply", root.id);
  await json(`${message(channelId, root.id)}`, { method: "PATCH", cookie: owner, body: { body: "Edited thread", expectedVersion: 0 } });
  await json(`${message(channelId, reply.id)}/reactions`, { method: "POST", cookie: owner, body: { emoji: "👍", reacted: true } });
  assert.equal((await request(`${message(channelId, reply.id)}/pin`, { method: "PUT", cookie: owner, body: { pinned: true } })).status, 204);

  const updated = await changes(member, channelId, before.cursor);
  assert.deepEqual(updated.created, [reply.id]);
  assert.deepEqual(updated.removed, []);
  assert.ok(!updated.messages.some(({ id }) => id === unaffected.id));
  assert.equal(updated.messages.find(({ id }) => id === root.id)?.body, "Edited thread");
  const updatedReply = updated.messages.find(({ id }) => id === reply.id);
  assert.deepEqual(updatedReply?.reactions, [{ emoji: "👍", count: 1, reacted: false }]);
  assert.ok(updatedReply?.pinnedAt);
  assert.equal(updated.threads[root.id].replyCount, 1);
  assert.equal(updated.threads[root.id].following, true, "replying follows the thread for that viewer");
  const pins = await json(scoped(`${chat}/pins`, channelId), { cookie: member });
  assert.deepEqual(ids(pins.messages), [reply.id]);

  await json(scoped(`${chat}/read`, channelId), { method: "POST", cookie: member, body: { threadId: null, through: root.sequence } });
  await json(scoped(`${chat}/read`, channelId), { method: "POST", cookie: member, body: { threadId: root.id, through: reply.sequence } });
  await json(`${chat}/threads/${root.id}/follow`, { method: "POST", cookie: member, body: { following: false } });
  const memberRead = await changes(member, channelId, updated.cursor);
  assert.equal(memberRead.readThrough, root.sequence);
  assert.equal(memberRead.threads[root.id].readThrough, reply.sequence);
  assert.equal(memberRead.threads[root.id].following, false);
  const ownerRead = await changes(owner, channelId, updated.cursor);
  assert.equal(ownerRead.cursor, memberRead.cursor, "the cursor advances over viewer-only events");
  assert.equal(ownerRead.readThrough, 0);
  assert.deepEqual(ownerRead.messages, []);
  assert.deepEqual(ownerRead.threads, {});

  assert.equal((await request(message(channelId, root.id), { method: "DELETE", cookie: owner })).status, 204);
  const tombstone = await changes(member, channelId, memberRead.cursor);
  assert.equal(tombstone.messages.find(({ id }) => id === root.id)?.deleted, true);
  assert.equal(tombstone.threads[root.id].replyCount, 1);
  assert.equal((await request(message(channelId, reply.id), { method: "DELETE", cookie: member })).status, 204);
  const removed = await changes(member, channelId, tombstone.cursor);
  assert.deepEqual([...removed.removed].sort(), [root.id, reply.id].sort());
  assert.deepEqual((await json(scoped(`${chat}/pins`, channelId), { cookie: member })).messages, []);
  assert.equal((await request(scoped(`${chat}/thread`, channelId, { threadId: root.id }), { cookie: member })).status, 404);
  assert.deepEqual(await changes(member, channelId, removed.cursor + 100), { cursor: removed.cursor, reset: true });

  await json(channel(channelId), { method: "PATCH", cookie: owner, body: { name: `renamed-${randomUUID().slice(0, 10)}`, description: "Renamed for the cursor test" } });
  assert.deepEqual(await changes(member, channelId, removed.cursor), { cursor: removed.cursor + 1, reset: true });
  assert.equal((await request(grant, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await request(scoped(`${chat}/changes`, channelId, { after: removed.cursor }), { cookie: member })).status, 404);
});

test("shared reply previews stay current across readers, profile changes and reply deletion", async () => {
  const [owner, member] = await signInDemo();
  const channelId = await createChannel(owner, "workspace");
  const root = await send(owner, channelId, "Shared preview root");
  const otherReply = await send(member, channelId, "Second preview author", root.id);
  const lastReply = await send(owner, channelId, "Newest reply", root.id);
  const [ownerPage, memberPage] = await Promise.all([thread(owner, channelId, root.id), thread(member, channelId, root.id)]);
  assert.deepEqual(ownerPage.summary.people.map(({ id }) => id), [lastReply.author.id, otherReply.author.id]);
  assert.deepEqual(memberPage.summary.people, ownerPage.summary.people);
  assert.equal(memberPage.summary.unreadCount, 1);

  await json(scoped(`${chat}/read`, channelId), { method: "POST", cookie: member, body: { threadId: root.id, through: lastReply.sequence } });
  await json(`${chat}/threads/${root.id}/follow`, { method: "POST", cookie: member, body: { following: false } });
  const [afterMemberRead, unchangedOwner] = await Promise.all([thread(member, channelId, root.id), thread(owner, channelId, root.id)]);
  assert.equal(afterMemberRead.summary.unreadCount, 0);
  assert.equal(afterMemberRead.summary.following, false);
  assert.equal(unchangedOwner.summary.unreadCount, 1);
  assert.equal(unchangedOwner.summary.following, true);
  assert.equal(unchangedOwner.summary.readThrough, 0);
  assert.deepEqual(afterMemberRead.summary.people, unchangedOwner.summary.people);

  const rename = (name) => json("/api/profile", { method: "PATCH", cookie: member, body: { name } });
  const editedName = `Preview ${randomUUID().slice(0, 8)}`;
  try {
    await rename(editedName);
    const renamed = await thread(owner, channelId, root.id);
    assert.equal(renamed.cursor, unchangedOwner.cursor);
    assert.equal(renamed.summary.people[1].name, editedName);

    assert.equal((await request(message(channelId, otherReply.id), { method: "DELETE", cookie: member })).status, 204);
    const shortened = await changes(owner, channelId, renamed.cursor);
    assert.deepEqual(shortened.removed, [otherReply.id]);
    assert.equal(shortened.threads[root.id].replyCount, 1);
    assert.equal(shortened.threads[root.id].latest, lastReply.createdAt);
    assert.deepEqual(shortened.threads[root.id].people.map(({ id }) => id), [lastReply.author.id]);
  } finally {
    await rename(otherReply.author.name);
  }
});

test("a handoff permalink and incremental status use the handoff's message", async (t) => {
  const [owner, member] = await signInDemo();
  const channelId = await createChannel(owner, "workspace");
  const { user: recipient } = await json(chat, { cookie: member });
  const root = await send(owner, channelId, "Handoff discussion");
  const agentsPath = `${channel(channelId)}/agents`;
  const provision = async (cookie, name) => {
    const { agent, token } = await json(agentsPath, { method: "POST", cookie, body: { name } }, 201);
    t.after(async () => {
      assert.equal((await request(`${agentsPath}/${agent.id}`, { method: "DELETE", cookie })).status, 204);
    });
    return token;
  };
  const callAgent = (token, name, body) => json(`/api/v1/agent/tools/${name}`, {
    method: "POST", body, headers: { Authorization: `Bearer ${token}` },
  });
  const sender = await provision(owner, "History sender");
  const receiver = await provision(member, "History receiver");
  const { handoff } = await callAgent(sender, "eldstad_create_handoff", {
    threadRef: root.id, recipientId: recipient.id, summary: "Check pagination", request: "Verify the handoff link.", idempotencyKey: randomUUID(),
  });
  const linked = await history(member, channelId, { targetKind: "handoffs", targetId: handoff.id });
  assert.equal(linked.thread.root.id, root.id);
  assert.equal(linked.thread.page.messages.find(({ id }) => id === handoff.messageId)?.handoff?.state, "pending");

  await callAgent(receiver, "eldstad_pick_up_handoff", { handoffRef: handoff.id });
  const updated = await changes(member, channelId, linked.cursor);
  assert.deepEqual(updated.created, []);
  assert.equal(updated.messages.find(({ id }) => id === handoff.messageId)?.handoff?.state, "picked_up");
});
