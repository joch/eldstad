import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { activity, json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const follow = (cookie, threadId, following, status) =>
  json(`${chat}/threads/${threadId}/follow`, { method: "POST", cookie, body: { following } }, status);
const snapshot = (cookie, channelId) => json(`${chat}?channelId=${channelId}`, { cookie });

async function createChannel(cookie, visibility) {
  const { channel } = await json(`${chat}/channels`, {
    method: "POST", cookie, body: { name: `activity-${randomUUID().slice(0, 12)}`, visibility },
  }, 201);
  return channel;
}

async function send(cookie, channelId, body, threadId = null) {
  const { message } = await json(`${chat}/messages?channelId=${channelId}`, {
    method: "POST", cookie, body: { idempotencyKey: randomUUID(), body, threadId },
  });
  return message;
}

function markRead(cookie, channelId, threadId, through) {
  return json(`${chat}/read?channelId=${channelId}`, { method: "POST", cookie, body: { threadId, through } });
}

test("Activity surfaces followed replies and keeps read threads available", async () => {
  const [owner, member] = await signInDemo();
  const channel = await createChannel(owner, "workspace");
  assert.equal((await request(`${chat}/activity`)).status, 401);
  assert.equal((await request(`${chat}/activity/summary`)).status, 401);

  const root = await send(owner, channel.id, "Followed root");
  assert.deepEqual((await snapshot(owner, channel.id)).followedThreadIds, [root.id]);
  assert.deepEqual((await snapshot(member, channel.id)).followedThreadIds, []);
  assert.ok(!(await activity(owner)).threads.some(({ threadId }) => threadId === root.id));

  const reply = await send(member, channel.id, "A reply from another member", root.id);
  const ownerEntry = (await activity(owner)).threads.find(({ threadId }) => threadId === root.id);
  assert.deepEqual(ownerEntry, {
    threadId: root.id, channelId: channel.id, channelName: channel.name, subject: root.body,
    latestReply: { author: reply.author, body: reply.body, createdAt: reply.createdAt },
    latestReplyId: reply.id, firstUnreadReplyId: reply.id, unreadCount: 1,
  });
  const memberEntry = (await activity(member)).threads.find(({ threadId }) => threadId === root.id);
  assert.equal(memberEntry.unreadCount, 0);
  assert.equal(memberEntry.latestReplyId, reply.id);
  assert.equal(memberEntry.firstUnreadReplyId, undefined);
  assert.deepEqual((await snapshot(member, channel.id)).followedThreadIds, [root.id]);

  await markRead(owner, channel.id, null, root.sequence);
  assert.equal((await activity(owner)).threads.find(({ threadId }) => threadId === root.id).unreadCount, 1);
  await markRead(owner, channel.id, root.id, reply.sequence);
  assert.equal((await activity(owner)).threads.find(({ threadId }) => threadId === root.id).unreadCount, 0);
  await json(`${chat}/channels/${channel.id}/unread`, { method: "POST", cookie: owner, body: { messageId: reply.id } });
  assert.equal((await activity(owner)).threads.find(({ threadId }) => threadId === root.id).unreadCount, 1);
  await markRead(owner, channel.id, root.id, reply.sequence);
  const newReply = await send(member, channel.id, "Another reply", root.id);
  const entry = (await activity(owner)).threads.find(({ threadId }) => threadId === root.id);
  assert.equal(entry.unreadCount, 1);
  assert.equal(entry.latestReply.body, newReply.body);

  const before = await snapshot(owner, channel.id);
  assert.deepEqual(await follow(owner, root.id, false), { following: false });
  const after = await snapshot(owner, channel.id);
  assert.ok(after.cursor > before.cursor);
  assert.deepEqual(after.followedThreadIds, []);
  assert.deepEqual(await follow(owner, root.id, false), { following: false });
  assert.equal((await snapshot(owner, channel.id)).cursor, after.cursor, "retrying the same follow choice is a no-op");
  await send(owner, channel.id, "I chose to keep this thread unfollowed", root.id);
  assert.ok(!(await activity(owner)).threads.some(({ threadId }) => threadId === root.id));
  assert.deepEqual(await follow(owner, root.id, true), { following: true });
  assert.equal((await activity(owner)).threads.find(({ threadId }) => threadId === root.id).unreadCount, 1);
  assert.equal((await request(`${chat}/threads/${newReply.id}/follow`, {
    method: "POST", cookie: owner, body: { following: true },
  })).status, 404);

  const deleted = await send(member, channel.id, "Removed from history", root.id);
  const otherUnread = await send(member, channel.id, "The later unread reply", root.id);
  const latestOwn = await send(owner, channel.id, "My latest reply", root.id);
  assert.equal((await request(`${chat}/channels/${channel.id}/messages/${deleted.id}`, { method: "DELETE", cookie: member })).status, 204);
  const multiple = (await activity(owner)).threads.find(({ threadId }) => threadId === root.id);
  assert.equal(multiple.unreadCount, 2);
  assert.equal(multiple.firstUnreadReplyId, newReply.id);
  assert.equal(multiple.latestReplyId, latestOwn.id);
  await markRead(owner, channel.id, root.id, newReply.sequence);
  const afterFirst = (await activity(owner)).threads.find(({ threadId }) => threadId === root.id);
  assert.equal(afterFirst.unreadCount, 1);
  assert.equal(afterFirst.firstUnreadReplyId, otherUnread.id);

  assert.equal((await request(`${chat}/channels/${channel.id}/messages/${root.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await activity(owner)).threads.find(({ threadId }) => threadId === root.id)?.firstUnreadReplyId, otherUnread.id);
});

test("Activity and follow changes respect private channel access", async () => {
  const [owner, member] = await signInDemo();
  const channel = await createChannel(owner, "private");
  const root = await send(owner, channel.id, "Only in the private channel");
  const reply = await send(owner, channel.id, "Private follow-up", root.id);
  const { user: teammate } = await json(chat, { cookie: member });
  const grant = `${chat}/channels/${channel.id}/members/${teammate.id}`;
  assert.deepEqual(await follow(member, root.id, true, 404), await follow(member, randomUUID(), true, 404));
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);

  assert.ok(!(await activity(member)).threads.some(({ threadId }) => threadId === root.id));
  assert.deepEqual(await follow(member, root.id, true), { following: true });
  assert.deepEqual((await snapshot(member, channel.id)).followedThreadIds, [root.id]);
  const visible = (await activity(member)).threads.find(({ threadId }) => threadId === root.id);
  assert.equal(visible.latestReply.body, reply.body);
  assert.equal(visible.unreadCount, 1);

  assert.equal((await request(grant, { method: "DELETE", cookie: owner })).status, 204);
  assert.ok(!(await activity(member)).threads.some(({ threadId }) => threadId === root.id));
  await follow(member, root.id, false, 404);
});

test("channel defaults persist per member independently of followed replies and device registration", async () => {
  const [owner, member] = await signInDemo();
  const config = (cookie) => json("/api/push/config", { cookie });
  const update = (cookie, defaultChannelMode) =>
    request("/api/push/preferences", { method: "PATCH", cookie, body: { defaultChannelMode } });
  const ownerBefore = await config(owner);
  const memberBefore = await config(member);
  assert.equal((await update(undefined, "all")).status, 401);
  assert.equal((await update(member, "default")).status, 400, "a workspace default cannot inherit itself");
  try {
    for (const defaultChannelMode of ["all", "mentions", "muted", null]) {
      assert.equal((await update(member, defaultChannelMode)).status, 204);
      assert.deepEqual(await config(member), { ...memberBefore, defaultChannelMode });
      assert.deepEqual(await config(owner), ownerBefore);
    }
  } finally {
    assert.equal((await update(member, memberBefore.defaultChannelMode)).status, 204);
  }
});

test("followed reply push settings persist per signed-in account", async () => {
  const [owner, member] = await signInDemo();
  const config = "/api/push/config";
  const preferences = "/api/push/preferences";
  const update = (cookie, followedThreads) => request(preferences, { method: "PATCH", cookie, body: { followedThreads } });
  const enabled = async (cookie) => (await json(config, { cookie })).followedThreads;

  assert.equal((await request(config)).status, 401);
  assert.equal((await update(undefined, true)).status, 401);
  assert.equal((await update(owner, "true")).status, 400);
  const ownerBefore = await enabled(owner);
  const memberBefore = await enabled(member);
  assert.equal(typeof ownerBefore, "boolean");
  assert.equal(typeof memberBefore, "boolean");
  try {
    assert.equal((await update(owner, !ownerBefore)).status, 204);
    assert.equal(await enabled(owner), !ownerBefore);
    assert.equal(await enabled(member), memberBefore);
    assert.equal((await update(owner, false)).status, 204);
    assert.equal(await enabled(owner), false);
  } finally {
    assert.equal((await update(owner, ownerBefore)).status, 204);
  }
});
