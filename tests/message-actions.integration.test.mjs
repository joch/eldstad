import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channelPath = (channelId) => `${chat}/channels/${channelId}`;
const reactionPath = (channelId, messageId) => `${channelPath(channelId)}/messages/${messageId}/reactions`;
const scoped = (path, channelId) => `${chat}${path}?channelId=${channelId}`;
const snapshot = (cookie, channelId) => json(scoped("", channelId), { cookie });
const publicPerson = ({ id, name, avatarId }) => ({ id, name, ...(avatarId && { avatarId }) });

async function send(cookie, channelId, body, threadId = null) {
  const response = await json(scoped("/messages", channelId), {
    method: "POST", cookie, body: { body, threadId, idempotencyKey: randomUUID() },
  });
  return response.message;
}

async function createChannel(owner, visibility) {
  const result = await json(`${chat}/channels`, {
    method: "POST", cookie: owner, body: { name: `actions-${randomUUID().slice(0, 12)}`, visibility },
  }, 201);
  return result.channel;
}

test("quick reactions are shared with channel members and capture only the viewer's selection", async () => {
  const [owner, member] = await signInDemo();
  const channel = await createChannel(owner, "private");
  const mainChannel = await json(chat, { cookie: member });
  const root = await send(owner, channel.id, "Can we check the release on a phone?");
  const reply = await send(owner, channel.id, "The iPhone checks passed.", root.id);
  const endpoint = reactionPath(channel.id, reply.id);
  const wrongChannel = reactionPath(mainChannel.channel.id, reply.id);
  const body = { emoji: "👍", reacted: true };

  assert.equal((await request(endpoint, { method: "POST", body })).status, 401);
  assert.equal((await request(endpoint, { method: "POST", cookie: member, body })).status, 404);
  assert.equal((await request(wrongChannel, { method: "POST", cookie: owner, body })).status, 404);
  assert.equal((await request(endpoint)).status, 401);
  assert.equal((await request(endpoint, { cookie: member })).status, 404);
  assert.equal((await request(wrongChannel, { cookie: owner })).status, 404);
  assert.equal((await request(endpoint, {
    method: "POST", cookie: owner, body: { emoji: "x", reacted: true },
  })).status, 400);

  const memberUrl = `${channelPath(channel.id)}/members/${mainChannel.user.id}`;
  assert.equal((await request(memberUrl, { method: "PUT", cookie: owner })).status, 204);
  const react = (cookie, reacted = true) => json(endpoint, { method: "POST", cookie, body: { ...body, reacted } });
  assert.deepEqual(await react(owner), { reactions: [{ emoji: "👍", count: 1, reacted: true }] });
  const otherView = await snapshot(member, channel.id);
  assert.deepEqual(otherView.messages.find(({ id }) => id === reply.id).reactions, [{ emoji: "👍", count: 1, reacted: false }]);
  assert.equal(otherView.messages.find(({ id }) => id === root.id).reactions, undefined);
  await Promise.all([react(member), react(member)]);
  const bothView = await snapshot(owner, channel.id);
  assert.deepEqual(bothView.messages.find(({ id }) => id === reply.id).reactions, [{ emoji: "👍", count: 2, reacted: true }]);
  const ownerPerson = publicPerson(bothView.user);
  const memberPerson = publicPerson(mainChannel.user);
  assert.deepEqual(await json(endpoint, { cookie: member }), { reactions: [{ emoji: "👍", people: [ownerPerson, memberPerson] }] });
  assert.deepEqual(await json(reactionPath(channel.id, root.id), { cookie: member }), { reactions: [] });
  await react(member);
  assert.equal((await snapshot(owner, channel.id)).cursor, bothView.cursor, "duplicate operations need no new event");
  assert.deepEqual(await react(member, false), { reactions: [{ emoji: "👍", count: 1, reacted: false }] });
  assert.deepEqual(await react(owner, false), { reactions: [] });
  assert.equal((await snapshot(owner, channel.id)).messages.find(({ id }) => id === reply.id).reactions, undefined);
  assert.deepEqual(await json(endpoint, { cookie: owner }), { reactions: [] });

  await react(member);
  assert.equal((await request(memberUrl, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await request(endpoint, { method: "POST", cookie: member, body })).status, 404);
  assert.equal((await request(endpoint, { cookie: member })).status, 404);
  await json(`${channelPath(channel.id)}/archive`, { method: "PATCH", cookie: owner, body: { archived: true } });
  assert.deepEqual(await json(endpoint, { cookie: owner }), { reactions: [{ emoji: "👍", people: [memberPerson] }] });
});

test("reaction rosters group emoji in direct messages and exclude deleted messages", async () => {
  const [owner, member] = await signInDemo();
  const { user: ownerUser } = await json(chat, { cookie: owner });
  const { user: memberUser } = await json(chat, { cookie: member });
  const { channel } = await json(`${chat}/direct-messages`, { method: "POST", cookie: owner, body: { userId: memberUser.id } });
  const message = await send(owner, channel.id, "Reactions in a direct message");
  const endpoint = reactionPath(channel.id, message.id);
  await json(endpoint, { method: "POST", cookie: owner, body: { emoji: "✅", reacted: true } });
  await json(endpoint, { method: "POST", cookie: member, body: { emoji: "👀", reacted: true } });

  const { reactions } = await json(endpoint, { cookie: member });
  assert.deepEqual(Object.fromEntries(reactions.map(({ emoji, people }) => [emoji, people])), {
    "✅": [publicPerson(ownerUser)], "👀": [publicPerson(memberUser)],
  });
  assert.equal((await request(`${channelPath(channel.id)}/messages/${message.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await request(endpoint, { cookie: member })).status, 404);
});

test("Unicode emoji reactions preserve complete sequences and group presentation variants", async () => {
  const [owner, member] = await signInDemo();
  const channel = await createChannel(owner, "workspace");
  const message = await send(owner, channel.id, "Pick any emoji to react.");
  const endpoint = reactionPath(channel.id, message.id);
  const react = (cookie, emoji, reacted = true) => json(endpoint, { method: "POST", cookie, body: { emoji, reacted } });

  const emojiSequences = ["🚀", "👩🏽‍💻", "🇸🇪", "1️⃣", "🏳️‍🌈"];
  for (const emoji of emojiSequences) await react(owner, emoji);
  await react(owner, "❤");
  const beforeDuplicate = await snapshot(owner, channel.id);
  await react(owner, "❤️");
  assert.equal((await snapshot(owner, channel.id)).cursor, beforeDuplicate.cursor);
  await react(member, "❤️");

  const memberView = await snapshot(member, channel.id);
  const { reactions } = memberView.messages.find(({ id }) => id === message.id);
  assert.deepEqual(Object.fromEntries(reactions.map(({ emoji, ...selection }) => [emoji, selection])), {
    ...Object.fromEntries(emojiSequences.map((emoji) => [emoji, { count: 1, reacted: false }])),
    "❤️": { count: 2, reacted: true },
  });
  const roster = await json(endpoint, { cookie: member });
  assert.deepEqual(roster.reactions.find(({ emoji }) => emoji === "❤️").people, [publicPerson(beforeDuplicate.user), publicPerson(memberView.user)]);

  for (const emoji of ["", "rocket", "1", "🚀🚀", "🚀\n", "👩‍🚀‍🙂", "🇦", ":custom:"]) {
    assert.equal((await request(endpoint, { method: "POST", cookie: owner, body: { emoji, reacted: true } })).status, 400,
      `reject invalid reaction ${JSON.stringify(emoji)}`);
  }
  assert.equal((await snapshot(owner, channel.id)).cursor, memberView.cursor);

  const afterRemoval = await react(owner, "❤", false);
  assert.deepEqual(afterRemoval.reactions.find(({ emoji }) => emoji === "❤️"), { emoji: "❤️", count: 1, reacted: false });
});

test("Mark unread rewinds only the selected conversation for the active user", async () => {
  const [owner, member] = await signInDemo();
  const channel = await createChannel(owner, "workspace");
  const root = await send(owner, channel.id, "First channel message");
  const nextRoot = await send(owner, channel.id, "Second channel message");
  const first = await send(owner, channel.id, "First reply", root.id);
  const next = await send(owner, channel.id, "Second reply", root.id);
  const markRead = (cookie, threadId, through) => json(scoped("/read", channel.id), {
    method: "POST", cookie, body: { threadId, through },
  });
  const change = (cookie, messageId, status = 200) => json(`${channelPath(channel.id)}/unread`, {
    method: "POST", cookie, body: { messageId },
  }, status);

  await markRead(member, null, nextRoot.sequence);
  await markRead(member, root.id, next.sequence);
  await markRead(owner, root.id, next.sequence);
  assert.deepEqual(await change(member, next.id), { scopeId: root.id, through: first.sequence });
  const threadUnread = await snapshot(member, channel.id);
  assert.equal(threadUnread.readPositions[root.id], first.sequence);
  assert.equal(threadUnread.readPositions[channel.id], nextRoot.sequence);
  assert.equal((await snapshot(owner, channel.id)).readPositions[root.id], next.sequence);
  await change(member, next.id);
  assert.equal((await snapshot(member, channel.id)).cursor, threadUnread.cursor);
  assert.deepEqual(await change(member, first.id), { scopeId: root.id, through: 0 });
  assert.deepEqual(await change(member, next.id), { scopeId: root.id, through: 0 }, "keeps an older unread reply unread");
  assert.deepEqual(await change(member, nextRoot.id), { scopeId: channel.id, through: root.sequence });
  assert.deepEqual(await change(member, root.id), { scopeId: channel.id, through: 0 });
  const initialUnread = await snapshot(member, channel.id);
  assert.equal(initialUnread.readPositions[root.id], undefined);
  assert.equal(initialUnread.readPositions[channel.id], undefined);

  await change(undefined, root.id, 401);
  await change(member, randomUUID(), 404);
});
