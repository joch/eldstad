import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channels = `${chat}/channels`;
const savedMessages = `${chat}/saved-messages`;
const messagePath = (channelId, messageId) => `${channels}/${channelId}/messages/${messageId}`;
const saveOptions = (cookie, saved) => ({ method: "PUT", cookie, body: { saved } });
const save = (cookie, channelId, messageId, saved = true) => json(`${messagePath(channelId, messageId)}/saved`, saveOptions(cookie, saved));
const savedIn = async (cookie, channelId) => (await json(savedMessages, { cookie })).messages.filter((message) => message.channelId === channelId);
const snapshot = (cookie, channelId) => json(`${chat}?channelId=${channelId}`, { cookie });

async function createChannel(cookie, visibility) {
  const { channel } = await json(channels, {
    method: "POST", cookie, body: { name: `saved-${randomUUID().slice(0, 10)}`, visibility },
  }, 201);
  return channel;
}

async function send(cookie, channelId, body, threadId = null) {
  const { message } = await json(`${chat}/messages?channelId=${channelId}`, {
    method: "POST", cookie, body: { body, threadId, idempotencyKey: randomUUID() },
  });
  return message;
}

test("saved posts and replies are private, idempotent, and separate from channel activity", async () => {
  const [owner, member] = await signInDemo();
  const room = await createChannel(owner, "workspace");
  const root = await send(owner, room.id, "First channel post");
  const reply = await send(owner, room.id, "Reply with  extra\nspacing", root.id);
  const before = await snapshot(member, room.id);
  const endpoint = `${messagePath(room.id, root.id)}/saved`;
  assert.equal((await request(savedMessages)).status, 401);
  assert.equal((await request(endpoint, saveOptions(undefined, true))).status, 401);
  assert.equal((await request(`${messagePath(room.id, randomUUID())}/saved`, saveOptions(member, true))).status, 404);
  const savedRoot = (await save(member, room.id, root.id)).message;
  const savedReply = (await save(member, room.id, reply.id)).message;
  assert.ok(!Number.isNaN(Date.parse(savedRoot.savedAt)));
  assert.deepEqual(savedRoot, {
    author: root.author, channelId: room.id, channelName: room.name, direct: false, messageId: root.id,
    preview: root.body, savedAt: savedRoot.savedAt, threadId: null,
  });
  assert.deepEqual(savedReply, {
    author: reply.author, channelId: room.id, channelName: room.name, direct: false, messageId: reply.id,
    preview: "Reply with extra spacing", savedAt: savedReply.savedAt, threadId: root.id,
  });
  assert.deepEqual(await save(member, room.id, root.id), { message: savedRoot });
  assert.deepEqual(await savedIn(member, room.id), [savedReply, savedRoot]);
  assert.deepEqual(await savedIn(owner, room.id), []);
  const response = await request(savedMessages, { cookie: member });
  assert.match(response.headers.get("cache-control"), /no-store/);
  const after = await snapshot(member, room.id);
  assert.equal(after.cursor, before.cursor);
  assert.deepEqual(after.readPositions, before.readPositions);

  await save(owner, room.id, root.id);
  assert.deepEqual(await save(member, room.id, root.id, false), { message: null });
  assert.deepEqual(await save(member, room.id, root.id, false), { message: null });
  assert.deepEqual(await savedIn(member, room.id), [savedReply]);
  assert.deepEqual((await savedIn(owner, room.id)).map(({ messageId }) => messageId), [root.id]);
  const [savedAgain, removed] = await Promise.all([save(member, room.id, reply.id), save(member, room.id, reply.id, false)]);
  assert.equal(savedAgain.message?.messageId, reply.id);
  assert.deepEqual(removed, { message: null });
  await save(member, room.id, reply.id, false);
  await save(owner, room.id, root.id, false);
});

test("saved messages preserve save order across rooms and retain integration authors", async () => {
  const [owner, member] = await signInDemo();
  const integrationRoom = await createChannel(owner, "workspace");
  const conversationRoom = await createChannel(owner, "workspace");
  const name = "Build notifications";
  const { webhook, discordUrl } = await json(`${chat}/webhooks?channelId=${integrationRoom.id}`, {
    method: "POST", cookie: owner, body: { name },
  }, 201);
  const delivery = new URL(discordUrl);
  delivery.searchParams.set("wait", "true");
  const content = "Build complete";
  const { id: integrationPostId } = await json(delivery, { method: "POST", body: { content } });
  const conversationPost = await send(owner, conversationRoom.id, "Ready to review");

  const { message: conversationSave } = await save(member, conversationRoom.id, conversationPost.id);
  const { message: integrationSave } = await save(member, integrationRoom.id, integrationPostId);
  assert.deepEqual(integrationSave, {
    author: { id: webhook.id, name, kind: "integration" }, channelId: integrationRoom.id,
    channelName: integrationRoom.name, direct: false, messageId: integrationPostId,
    preview: content, savedAt: integrationSave.savedAt, threadId: null,
  });
  const { messages } = await json(savedMessages, { cookie: member });
  const roomIds = new Set([integrationRoom.id, conversationRoom.id]);
  assert.deepEqual(messages.filter(({ channelId }) => roomIds.has(channelId)), [integrationSave, conversationSave]);

  await save(member, integrationRoom.id, integrationPostId, false);
  await save(member, conversationRoom.id, conversationPost.id, false);
});

test("saved messages reflect edits, deletion, archive, and current access to private conversations", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/session", { cookie: member });
  const room = await createChannel(owner, "private");
  const root = await send(owner, room.id, "Before the edit");
  const endpoint = messagePath(room.id, root.id);
  const membership = `${channels}/${room.id}/members/${user.id}`;
  const noAccess = async () => (await request(`${endpoint}/saved`, saveOptions(member, true))).status;
  assert.equal(await noAccess(), 404);
  assert.equal((await request(membership, { method: "PUT", cookie: owner })).status, 204);
  await save(member, room.id, root.id);
  const updated = "After the edit";
  await json(endpoint, { method: "PATCH", cookie: owner, body: { body: updated, expectedVersion: root.editVersion ?? 0 } });
  assert.equal((await savedIn(member, room.id))[0]?.preview, updated);
  assert.equal((await request(membership, { method: "DELETE", cookie: owner })).status, 204);
  assert.deepEqual(await savedIn(member, room.id), []);
  assert.equal(await noAccess(), 404);
  assert.deepEqual(await save(member, room.id, root.id, false), { message: null });

  await json(`${channels}/${room.id}/archive`, { method: "PATCH", cookie: owner, body: { archived: true } });
  assert.equal((await save(owner, room.id, root.id)).message.preview, updated);
  assert.equal((await savedIn(owner, room.id))[0]?.messageId, root.id);
  await save(owner, room.id, root.id, false);

  const { channel: dm } = await json(`${chat}/direct-messages`, { method: "POST", cookie: owner, body: { userId: user.id } });
  const dmMessage = await send(owner, dm.id, "Saved direct message");
  const entry = (await save(member, dm.id, dmMessage.id)).message;
  assert.equal(entry.direct, true);
  assert.equal(entry.channelName, dmMessage.author.name);
  assert.ok(!(await savedIn(owner, dm.id)).some(({ messageId }) => messageId === dmMessage.id));
  assert.equal((await request(messagePath(dm.id, dmMessage.id), { method: "DELETE", cookie: owner })).status, 204);
  assert.ok(!(await savedIn(member, dm.id)).some(({ messageId }) => messageId === dmMessage.id));
  assert.equal((await request(`${messagePath(dm.id, dmMessage.id)}/saved`, saveOptions(member, true))).status, 404);
});
