import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const channelsPath = "/api/chat/channels";
const messageInput = (body, threadId = null) => ({ body, threadId, idempotencyKey: randomUUID() });

async function expectStatus(path, options, status) {
  const response = await request(path, options);
  assert.equal(response.status, status, `${options.method ?? "GET"} ${new URL(path, "http://localhost").pathname}`);
  return response;
}

test("channel owners can archive read-only history, restore it, and permanently delete it", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/session", { cookie: member });
  const { defaultChannelId, channels } = await json(channelsPath, { cookie: owner });
  const defaultChannel = channels.find(({ id }) => id === defaultChannelId);
  assert.ok(defaultChannel);
  await expectStatus(`${channelsPath}/${defaultChannelId}/archive`, {
    method: "PATCH", cookie: owner, body: { archived: true },
  }, 409);
  await expectStatus(`${channelsPath}/${defaultChannelId}`, {
    method: "DELETE", cookie: owner, body: { name: defaultChannel.name },
  }, 409);

  const name = "lifecycle-" + randomUUID().slice(0, 8);
  const { channel } = await json(channelsPath, { method: "POST", cookie: owner, body: { name, visibility: "private" } }, 201);
  const roomPath = `${channelsPath}/${channel.id}`;
  const archivePath = `${roomPath}/archive`;
  const apiChat = `/api/chat?channelId=${channel.id}`;
  const messages = `/api/chat/messages?channelId=${channel.id}`;
  const hooks = `/api/chat/webhooks?channelId=${channel.id}`;
  const share = `${roomPath}/share`;
  const remote = `/api/federation/remote/${channel.id}`;
  const fileId = randomUUID();
  const filePath = `${roomPath}/attachments/${fileId}`;
  const file = Buffer.from("A published attachment for the archive.");
  const searchTerm = "lifecycle" + randomUUID().replaceAll("-", "");

  await expectStatus(archivePath, { method: "PATCH", cookie: member, body: { archived: true } }, 404);
  await expectStatus(`${roomPath}/members/${user.id}`, { method: "PUT", cookie: owner }, 204);
  await expectStatus(archivePath, { method: "PATCH", cookie: member, body: { archived: true } }, 403);
  await expectStatus(roomPath, { method: "DELETE", cookie: member, body: { name } }, 403);
  await expectStatus(roomPath, { method: "DELETE", cookie: owner, body: { name: "wrong-name" } }, 409);

  await expectStatus(filePath, { method: "PUT", cookie: owner, body: file, type: "application/octet-stream",
    headers: { "X-Eldstad-Filename": "archive.txt" } }, 200);
  const { message: root } = await json(messages, { method: "POST", cookie: owner,
    body: { ...messageInput(searchTerm), attachmentIds: [fileId] } });
  const { message: reply } = await json(messages, { method: "POST", cookie: member,
    body: messageInput("Keep the reply", root.id) });
  const { url: hookUrl } = await json(hooks, { method: "POST", cookie: owner, body: { name: "Lifecycle webhook" } }, 201);
  const hookRequest = { method: "POST", body: { text: "Lifecycle webhooks must respect archival." } };
  await expectStatus(hookUrl, hookRequest, 200);

  const { url: invitation } = await json(share, { method: "POST", cookie: owner, body: {} }, 201);
  const accessToken = randomBytes(32).toString("base64url");
  const claim = { token: new URL(invitation).hash.slice(1), peerId: randomUUID(), peerName: "Lifecycle peer", accessToken };
  await expectStatus("/api/federation/redeem", { method: "POST", body: claim }, 200);
  const peer = { headers: { Authorization: `Bearer ${accessToken}` } };
  const remotePost = { ...peer, method: "POST", body: { ...messageInput("Keep the federated post"),
    author: { name: "Lifecycle peer", id: "lifecycle-peer" } } };
  const { message: sharedMessage } = await json(`${remote}/messages`, remotePost);
  await expectStatus(remote, peer, 200);

  const setPostingPolicy = (postingPolicy) => json(roomPath, { method: "PATCH", cookie: owner,
    body: { name, description: channel.description, postingPolicy } });
  await setPostingPolicy("moderators");
  await expectStatus(`${remote}/messages`, { ...remotePost, body: { ...remotePost.body,
    ...messageInput("A remote top-level post should be restricted.") } }, 403);
  const { message: sharedReply } = await json(`${remote}/messages`, { ...remotePost, body: { ...remotePost.body,
    ...messageInput("A remote member can still reply.", sharedMessage.id) } });
  assert.equal(sharedReply.threadId, sharedMessage.id);
  await expectStatus(hookUrl, hookRequest, 200);
  await setPostingPolicy("everyone");

  const archive = { method: "PATCH", cookie: owner, body: { archived: true } };
  const { channel: archived } = await json(archivePath, archive);
  assert.ok(Date.parse(archived.archivedAt));
  assert.equal(archived.canManageSettings, true);
  assert.equal(archived.canShare, false);
  assert.equal((await json(archivePath, archive)).channel.archivedAt, archived.archivedAt);

  const directory = await json(channelsPath, { cookie: member });
  assert.equal(directory.channels.some(({ id }) => id === channel.id), false);
  assert.equal(directory.archivedChannels.find(({ id }) => id === channel.id).archivedAt, archived.archivedAt);
  const historical = await json(apiChat, { cookie: member });
  assert.equal(historical.channel.archivedAt, archived.archivedAt);
  assert.ok([root, reply, sharedMessage].every(({ id }) => historical.messages.some((message) => message.id === id)));
  assert.deepEqual(await json(`/api/chat/resolve/messages/${root.id}`, { cookie: member }), { channelId: channel.id });
  assert.ok((await json(`/api/chat/search?q=${searchTerm}`, { cookie: member })).results.some(({ messageId }) => messageId === root.id));
  const download = await expectStatus(filePath, { cookie: member }, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), file);
  await json(`/api/chat/read?channelId=${channel.id}`, { method: "POST", cookie: member, body: { through: root.sequence, threadId: null } });
  await expectStatus(messages, { method: "POST", cookie: member, body: messageInput("Cannot post") }, 409);
  await expectStatus(share, { method: "POST", cookie: owner, body: {} }, 409);
  const disabledHook = await expectStatus(hookUrl, hookRequest, 409);
  assert.equal(await disabledHook.text(), "channel_archived");
  await expectStatus(remote, peer, 404);
  await expectStatus(`${remote}/messages`, remotePost, 404);
  await expectStatus("/api/federation/redeem", { method: "POST", body: claim }, 404);

  const restored = await json(archivePath, { method: "PATCH", cookie: owner, body: { archived: false } });
  assert.equal(restored.channel.archivedAt, undefined);
  assert.equal(restored.channel.canShare, true);
  assert.ok((await json(channelsPath, { cookie: member })).channels.some(({ id }) => id === channel.id));
  await json(messages, { method: "POST", cookie: member, body: messageInput("Restored channel accepts replies", root.id) });
  await expectStatus(hookUrl, hookRequest, 200);
  await expectStatus(remote, peer, 404);

  await expectStatus(roomPath, { method: "DELETE", cookie: owner, body: { name } }, 204);
  for (const path of [apiChat, `/api/chat/resolve/messages/${root.id}`, filePath]) {
    await expectStatus(path, { cookie: member }, 404);
  }
  await expectStatus(hookUrl, hookRequest, 403);
  assert.equal((await json(`/api/chat/search?q=${searchTerm}`, { cookie: owner })).results.length, 0);
  const deletion = await json(channelsPath, { cookie: owner });
  assert.equal([...deletion.channels, ...(deletion.archivedChannels ?? [])].some(({ id }) => id === channel.id), false);
});
