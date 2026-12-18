import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

test("link previews follow current private-channel membership and message revision", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/chat", { cookie: member });
  const { channel } = await json("/api/chat/channels", {
    cookie: owner, method: "POST", body: { name: "preview-" + randomUUID().slice(0, 10), visibility: "private" },
  }, 201);
  const { message } = await json("/api/chat/messages?channelId=" + channel.id, {
    cookie: owner, method: "POST",
    body: { body: "Skip https://example.org/?view=full", threadId: null, idempotencyKey: randomUUID() },
  });
  const channelPath = "/api/chat/channels/" + channel.id;
  const messagePath = channelPath + "/messages/" + message.id;
  const memberPath = channelPath + "/members/" + user.id;
  const preview = messagePath + "/link-preview/";
  assert.equal((await request(preview + "0")).status, 401);
  assert.equal((await request(preview + "0", { cookie: member })).status, 404);
  assert.deepEqual(await json(preview + "0", { cookie: owner }), { preview: null });
  assert.equal((await request(preview + "0/image", { cookie: owner })).status, 404);

  assert.equal((await request(memberPath, { cookie: owner, method: "PUT" })).status, 204);
  assert.deepEqual(await json(preview + "0", { cookie: member }), { preview: null });
  await json(messagePath, { cookie: owner, method: "PATCH", body: { body: "Link removed", expectedVersion: 0 } });
  assert.equal((await request(preview + "0", { cookie: member })).status, 404);
  assert.equal((await request(preview + "0/image", { cookie: member })).status, 404);
  assert.deepEqual(await json(preview + "1", { cookie: member }), { preview: null });

  assert.equal((await request(memberPath, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await request(preview + "1", { cookie: member })).status, 404);
  assert.equal((await request(messagePath, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await request(preview + "1", { cookie: owner })).status, 404);
});

test("authors can remove a link preview from the channel or a reply without editing the message", async () => {
  const [owner, author] = await signInDemo();
  const { user } = await json("/api/chat", { cookie: author });
  const { channel } = await json("/api/chat/channels", {
    cookie: owner, method: "POST", body: { name: "remove-preview-" + randomUUID().slice(0, 10), visibility: "private" },
  }, 201);
  const scoped = (path, params = {}) => `/api/chat/${path}?${new URLSearchParams({ channelId: channel.id, ...params })}`;
  const channelPath = "/api/chat/channels/" + channel.id;
  const memberPath = channelPath + "/members/" + user.id;
  assert.equal((await request(memberPath, { cookie: owner, method: "PUT" })).status, 204);
  const fileId = randomUUID();
  const attachmentPath = channelPath + "/attachments/" + fileId;
  const { attachment } = await json(attachmentPath, {
    cookie: author, method: "PUT", body: Buffer.from("The attachment survives"), type: "application/octet-stream",
    headers: { "X-Eldstad-Filename": "notes.txt" },
  });
  const send = async (input) => (await json(scoped("messages"), { cookie: author, method: "POST", body: input })).message;
  const original = {
    body: "Read https://example.org/article", threadId: null, attachmentIds: [fileId], idempotencyKey: randomUUID(),
  };
  const root = await send(original);
  const reply = await send({ body: "See https://example.org/reply", threadId: root.id, idempotencyKey: randomUUID() });
  const edit = (messageId, body, expectedVersion) => json(channelPath + "/messages/" + messageId, {
    cookie: author, method: "PATCH", body: { body, expectedVersion },
  });
  const { message: editedReply } = await edit(reply.id, reply.body + " too", 0);
  const previewPath = (messageId, version = 0) => channelPath + "/messages/" + messageId + "/link-preview/" + version;
  const remove = (messageId, version, cookie) => request(previewPath(messageId, version), { method: "DELETE", cookie });

  const before = await json(scoped("history"), { cookie: owner });
  assert.equal((await remove(root.id, 0)).status, 401);
  assert.equal((await remove(root.id, 0, owner)).status, 404, "even an owner cannot remove another author's preview");
  assert.equal((await remove(reply.id, 0, author)).status, 409);
  assert.equal((await json(scoped("history"), { cookie: owner })).cursor, before.cursor);
  assert.deepEqual((await Promise.all([remove(root.id, 0, author), remove(root.id, 0, author)])).map(({ status }) => status), [204, 204]);
  assert.equal((await remove(reply.id, 1, author)).status, 204);

  const { clientSendId, ...expectedRoot } = { ...root, linkPreviewRemoved: true };
  const { clientSendId: replySendId, ...expectedReply } = { ...editedReply, linkPreviewRemoved: true };
  assert.equal(replySendId, reply.clientSendId);
  const changed = await json(scoped("changes", { after: before.cursor }), { cookie: owner });
  assert.equal(changed.cursor, before.cursor + 2, "each removal emits one update even if retried concurrently");
  assert.deepEqual(changed.created, []);
  assert.deepEqual(changed.removed, []);
  assert.deepEqual(changed.messages.find(({ id }) => id === root.id), expectedRoot);
  assert.deepEqual(changed.messages.find(({ id }) => id === reply.id), expectedReply);
  assert.deepEqual(changed.threads, {});
  assert.deepEqual((await json(scoped("history"), { cookie: owner })).page.messages, [expectedRoot]);
  const thread = await json(scoped("thread", { threadId: root.id }), { cookie: owner });
  assert.deepEqual(thread.root, expectedRoot);
  assert.deepEqual(thread.page.messages, [expectedReply]);
  assert.equal(thread.summary.replyCount, 1);
  assert.deepEqual(await send(original), { ...expectedRoot, clientSendId }, "replaying a send preserves the suppression");
  assert.deepEqual(expectedRoot.attachments, [attachment]);
  assert.equal(await (await request(attachmentPath, { cookie: owner })).text(), "The attachment survives");

  assert.deepEqual(await json(previewPath(root.id), { cookie: owner }), { preview: null });
  assert.equal((await request(previewPath(reply.id, 1) + "/image", { cookie: owner })).status, 404);
  const { message: laterEdit } = await edit(root.id, root.body + " first", 0);
  assert.equal(laterEdit.editVersion, 1, "removal does not consume an edit revision");
  assert.equal(laterEdit.linkPreviewRemoved, true);
  assert.deepEqual(await json(previewPath(root.id, 1), { cookie: owner }), { preview: null });

  assert.equal((await request(memberPath, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await remove(root.id, 1, author)).status, 404);
});
