import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channelPath = (id) => `${chat}/channels/${id}`;
const messagePath = (channelId, messageId) => `${channelPath(channelId)}/messages/${messageId}`;
const scoped = (path, channelId) => `${path}?channelId=${channelId}`;
const snapshot = (cookie, id) => json(scoped(chat, id), { cookie });
const deleteMessage = (cookie, channelId, messageId) => request(messagePath(channelId, messageId), { cookie, method: "DELETE" });
const resolve = (cookie, kind, id, status = 200) => json(`${chat}/resolve/${kind}/${id}`, { cookie }, status);
const draft = (body, threadId = null, fields = {}) => ({ body, threadId, idempotencyKey: randomUUID(), ...fields });
const send = (cookie, channelId, body, status = 200) => json(scoped(`${chat}/messages`, channelId), { cookie, method: "POST", body }, status);
const search = (cookie, channelId, term) => json(`${scoped(`${chat}/search`, channelId)}&q=${encodeURIComponent(term)}`, { cookie });

async function createChannel(cookie, visibility) {
  const { channel } = await json(`${chat}/channels`, {
    cookie, method: "POST", body: { name: "delete-" + randomUUID().slice(0, 10), visibility },
  }, 201);
  return channel.id;
}

test("only the author can delete a message and an open thread keeps its remaining replies", async () => {
  const [owner, member] = await signInDemo();
  const id = await createChannel(owner, "workspace");
  const { user } = await snapshot(member, id);
  const label = "@" + user.name;
  const original = draft(label + " nebuladeletedroot", null, {
    references: [{ kind: "user", id: user.id, start: 0, end: label.length }],
  });
  const { message: root } = await send(owner, id, original);
  const { message: reply } = await send(member, id, draft("nebula surviving review", root.id));
  await json(`${messagePath(id, root.id)}/reactions`, { cookie: member, method: "POST", body: { emoji: "👍", reacted: true } });
  const before = await snapshot(member, id);
  assert.ok((await json(`${chat}/activity`, { cookie: member })).mentions.some(({ messageId }) => messageId === root.id));

  assert.equal((await deleteMessage(undefined, id, root.id)).status, 401);
  assert.equal((await deleteMessage(member, id, root.id)).status, 404);
  assert.equal((await deleteMessage(owner, id, reply.id)).status, 404, "channel ownership grants no deletion override");
  const stream = await request(`${scoped(`${chat}/events`, id)}&after=${before.cursor}`, { cookie: member });
  assert.equal(stream.status, 200);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let after;
  try {
    for (const response of await Promise.all([deleteMessage(owner, id, root.id), deleteMessage(owner, id, root.id)])) {
      assert.equal(response.status, 204);
    }
    after = await snapshot(member, id);
    assert.equal(after.cursor, before.cursor + 1);
    let frame = "";
    while (!frame.includes("event: change")) {
      const { value, done } = await reader.read();
      assert.ok(!done, "open readers receive the deletion update");
      frame += value;
    }
    assert.match(frame, new RegExp(`id: ${after.cursor}\\b`));
  } finally {
    await reader.cancel();
  }

  const [placeholder, remainingReply] = after.messages;
  assert.equal(placeholder.id, root.id);
  assert.equal(placeholder.deleted, true);
  assert.equal(placeholder.body, "");
  assert.equal(placeholder.references, undefined);
  assert.equal(placeholder.reactions, undefined);
  assert.deepEqual(remainingReply, reply);
  assert.equal((await resolve(member, "threads", root.id)).channelId, id);
  assert.equal((await resolve(member, "messages", root.id)).channelId, id);
  assert.deepEqual((await search(member, id, "nebuladeletedroot")).results, []);
  assert.ok(!(await json(`${chat}/activity`, { cookie: member })).mentions.some(({ messageId }) => messageId === root.id));
  const activity = await json(`${chat}/activity`, { cookie: owner });
  assert.equal(activity.threads.find(({ threadId }) => threadId === root.id)?.subject, "Message deleted");
  assert.equal((await request(messagePath(id, root.id), {
    cookie: owner, method: "PATCH", body: { body: "A deleted message cannot be edited", expectedVersion: 0 },
  })).status, 404);
  assert.equal((await request(`${messagePath(id, root.id)}/reactions`, {
    cookie: member, method: "POST", body: { emoji: "👍", reacted: true },
  })).status, 404);
  await send(owner, id, original, 409);

  const { message: newer } = await send(owner, id, draft("The discussion can continue", root.id));
  assert.equal((await deleteMessage(member, id, reply.id)).status, 204);
  await resolve(member, "messages", reply.id, 404);
  assert.deepEqual((await snapshot(owner, id)).messages.map(({ id }) => id), [root.id, newer.id]);
  assert.equal((await deleteMessage(owner, id, newer.id)).status, 204);
  assert.deepEqual((await snapshot(member, id)).messages, []);
  await resolve(member, "messages", root.id, 404);
  await resolve(member, "threads", root.id, 404);
  await send(member, id, draft("A thread with no remaining messages", root.id), 404);
});

test("deletion cuts off attachments and respects private channel membership", async () => {
  const [owner, member] = await signInDemo();
  const id = await createChannel(owner, "private");
  const { user } = await json(chat, { cookie: member });
  const membership = `${channelPath(id)}/members/${user.id}`;
  assert.equal((await request(membership, { cookie: owner, method: "PUT" })).status, 204);
  const fileId = randomUUID();
  const filePath = `${channelPath(id)}/attachments/${fileId}`;
  await json(filePath, { cookie: member, method: "PUT", body: Buffer.from("Disposable file contents"), type: "application/octet-stream",
    headers: { "X-Eldstad-Filename": "deletionfixture.txt" } });
  const { message } = await send(member, id, draft("deletionfixture caption", null, { attachmentIds: [fileId] }));
  const download = await request(filePath, { cookie: owner });
  assert.equal(await download.text(), "Disposable file contents");
  assert.equal((await search(owner, id, "deletionfixture")).results.length, 1);
  assert.equal((await request(membership, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await deleteMessage(member, id, message.id)).status, 404);
  assert.equal((await request(membership, { cookie: owner, method: "PUT" })).status, 204);
  assert.equal((await deleteMessage(member, id, message.id)).status, 204);
  assert.deepEqual((await snapshot(owner, id)).messages, []);
  for (const cookie of [owner, member]) assert.equal((await request(filePath, { cookie })).status, 404);
  assert.deepEqual((await search(owner, id, "deletionfixture")).results, []);
  await send(member, id, draft("The removed file cannot be sent again", null, { attachmentIds: [fileId] }), 404);
});

test("deleting a direct message removes its unread indicator without creating a new conversation", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json(chat, { cookie: member });
  const open = () => json(`${chat}/direct-messages`, { cookie: owner, method: "POST", body: { userId: user.id } });
  const { channel } = await open();
  const before = await snapshot(member, channel.id);
  const latestRoot = before.messages.findLast(({ threadId }) => threadId === null);
  if (latestRoot) {
    await json(scoped(`${chat}/read`, channel.id), {
      cookie: member, method: "POST", body: { threadId: null, through: latestRoot.sequence },
    });
  }
  const { message } = await send(owner, channel.id, draft("directdeletefixture"));
  assert.equal((await snapshot(member, channel.id)).channel.direct.unread, true);
  assert.equal((await deleteMessage(owner, channel.id, message.id)).status, 204);
  const after = await snapshot(member, channel.id);
  assert.equal(after.channel.direct.unread, false);
  assert.ok(!after.messages.some(({ id }) => id === message.id));
  assert.equal((await open()).channel.id, channel.id);
});
