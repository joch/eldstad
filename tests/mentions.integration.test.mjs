import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { activity, json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channelPath = (id) => `${chat}/channels/${id}`;
const snapshot = (cookie, id) => json(`${chat}?channelId=${id}`, { cookie });
const choices = (cookie, id, status) => json(channelPath(id) + "/references", { cookie }, status);
const markRead = (cookie, channelId, threadId, through) => json(`${chat}/read?channelId=${channelId}`, {
  cookie, method: "POST", body: { threadId, through },
});

function ref(kind, target, body, from = 0) {
  const label = (kind === "user" ? "@" : "#") + target.name;
  const start = body.indexOf(label, from);
  assert.ok(start >= 0, "the reference must appear in the message text");
  return { kind, id: target.id, start, end: start + label.length };
}

async function createChannel(cookie, visibility) {
  const { channel } = await json(`${chat}/channels`, {
    cookie, method: "POST", body: { name: `mentions-${randomUUID().slice(0, 8)}`, visibility },
  }, 201);
  return channel;
}

function post(cookie, channelId, body, status) {
  return json(`${chat}/messages?channelId=${channelId}`, { cookie, method: "POST", body }, status);
}

function input(body, references = [], threadId = null) {
  return { body, references, threadId, idempotencyKey: randomUUID() };
}

test("mention choices require a session and follow the source channel's membership", async () => {
  const [owner, member] = await signInDemo();
  const source = await createChannel(owner, "private");
  const anotherPrivate = await createChannel(owner, "private");
  const publicTarget = await createChannel(owner, "workspace");
  assert.equal((await request(channelPath(source.id) + "/references")).status, 401);
  assert.deepEqual(await choices(member, source.id, 404), await choices(member, randomUUID(), 404));

  const { user: teammate } = await json(chat, { cookie: member });
  const before = await choices(owner, source.id);
  assert.deepEqual(before.users, []);
  assert.ok(before.channels.some(({ id }) => id === source.id));
  assert.ok(before.channels.some(({ id }) => id === publicTarget.id));
  assert.ok(!before.channels.some(({ id }) => id === anotherPrivate.id));
  assert.ok(!(await choices(owner, publicTarget.id)).channels.some(({ id }) => id === source.id));
  const url = channelPath(source.id) + "/members/" + teammate.id;
  assert.equal((await request(url, { cookie: owner, method: "PUT" })).status, 204);
  assert.deepEqual((await choices(owner, source.id)).users, [{ id: teammate.id, name: teammate.name }]);
  assert.equal((await request(url, { cookie: owner, method: "DELETE" })).status, 204);
  assert.deepEqual((await choices(owner, source.id)).users, []);
});

test("members can mention an external agent in its granted channels", async (t) => {
  const [owner, sender] = await signInDemo();
  const channel = await createChannel(owner, "workspace");
  const elsewhere = await createChannel(owner, "workspace");
  const name = `Build bot ${randomUUID().slice(0, 8)}`;
  const { agent } = await json("/api/agents", { method: "POST", cookie: owner,
    body: { name, channelIds: [channel.id, elsewhere.id] } }, 201);
  const agentPath = `/api/agents/${agent.id}`;
  t.after(async () => { assert.equal((await request(agentPath, { method: "DELETE", cookie: owner })).status, 204); });

  const findAgent = async (channelId) => (await choices(sender, channelId)).agents?.find(({ id }) => id === agent.id);
  assert.deepEqual(await findAgent(channel.id), { id: agent.id, name });
  assert.deepEqual(await findAgent(elsewhere.id), { id: agent.id, name });
  const body = `@${name} please check this.`;
  const reference = { kind: "agent", id: agent.id, start: 0, end: name.length + 1 };
  const messageInput = input(body, [reference]);
  const { message } = await post(sender, channel.id, messageInput);
  assert.deepEqual(message.references, [reference]);
  assert.deepEqual((await post(sender, channel.id, messageInput)).message, message);

  await json(`${agentPath}/channels`, { method: "PUT", cookie: owner, body: { channelIds: [channel.id] } });
  assert.equal(await findAgent(elsewhere.id), undefined);
  await post(sender, elsewhere.id, input(body, [reference]), 422);
  assert.equal((await request(agentPath, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal(await findAgent(channel.id), undefined);
  await post(sender, channel.id, input(body, [reference]), 422);
  const history = await snapshot(sender, channel.id);
  assert.deepEqual(history.messages.find(({ id }) => id === message.id).references, [reference]);
});

test("mentions reach Activity in channel posts and unfollowed replies, with independent read state", async () => {
  const [owner, member] = await signInDemo();
  const source = await createChannel(owner, "workspace");
  const destination = await createChannel(owner, "workspace");
  const { user: teammate } = await json(chat, { cookie: member });
  const rootBody = `🧭 @${teammate.name} see #${destination.name}`;
  const references = [ref("user", teammate, rootBody), ref("channel", destination, rootBody)];
  const draft = input(rootBody, references);
  const { message: root } = await post(owner, source.id, draft);
  assert.deepEqual(root.references, references);
  assert.deepEqual((await post(owner, source.id, draft)).message, root);
  await post(owner, source.id, { ...draft, references: references.slice(0, 1) }, 409);

  const replyBody = `@${teammate.name} please check this. Thanks @${teammate.name}!`;
  const first = ref("user", teammate, replyBody);
  const second = ref("user", teammate, replyBody, first.end);
  const replyInput = input(replyBody, [first, second], root.id);
  const { message: reply } = await post(owner, source.id, replyInput);
  const { message: plain } = await post(owner, source.id, input(`Plain text @${teammate.name}`, [], root.id));
  await post(owner, source.id, replyInput);
  const state = await snapshot(member, source.id);
  assert.deepEqual(state.followedThreadIds, []);
  assert.deepEqual(state.messages.find(({ id }) => id === root.id).references, references);
  assert.deepEqual(state.messages.find(({ id }) => id === reply.id).references, [first, second]);

  const inbox = await activity(member);
  assert.ok(!inbox.threads.some(({ threadId }) => threadId === root.id));
  const hits = inbox.mentions.filter(({ channelId }) => channelId === source.id);
  assert.deepEqual(hits.map(({ messageId, threadId, unread }) => ({ messageId, threadId, unread })), [
    { messageId: reply.id, threadId: root.id, unread: true },
    { messageId: root.id, threadId: null, unread: true },
  ]);
  assert.ok(!inbox.mentions.some(({ messageId }) => messageId === plain.id));
  assert.equal(hits[0].author.name, reply.author.name);
  assert.equal(hits[0].body, replyBody);
  assert.equal((await json(chat + "/resolve/messages/" + hits[0].messageId, { cookie: member })).channelId, source.id);

  const ack = (cookie, messageId) => request(`${chat}/activity/mentions/${messageId}/read`, { method: "POST", cookie });
  const isUnread = async (id) => (await activity(member)).mentions.find(({ messageId }) => messageId === id).unread;
  assert.equal((await ack(undefined, reply.id)).status, 401);
  assert.equal((await ack(owner, reply.id)).status, 204);
  assert.equal(await isUnread(reply.id), true, "another member cannot acknowledge the recipient’s mention");
  assert.equal((await ack(member, reply.id)).status, 204);
  assert.equal(await isUnread(reply.id), false);
  assert.equal(await isUnread(root.id), true);
  assert.deepEqual((await snapshot(member, source.id)).readPositions, state.readPositions);
  await json(`${channelPath(source.id)}/unread`, { cookie: member, method: "POST", body: { messageId: reply.id } });
  assert.equal(await isUnread(reply.id), true, "explicit Mark unread rearms the mention even before catching up in the thread");

  await markRead(member, source.id, null, root.sequence);
  assert.equal((await activity(member)).mentions.find(({ messageId }) => messageId === root.id).unread, false);
  assert.equal((await activity(member)).mentions.find(({ messageId }) => messageId === reply.id).unread, true);
  await markRead(member, source.id, root.id, reply.sequence);
  assert.equal((await activity(member)).mentions.find(({ messageId }) => messageId === reply.id).unread, false);
  assert.ok(!(await activity(owner)).mentions.some(({ channelId }) => channelId === source.id));
});

test("editing preserves unchanged references and removes references whose text was deleted", async () => {
  const [owner, member] = await signInDemo();
  const source = await createChannel(owner, "workspace");
  const { user: teammate } = await json(chat, { cookie: member });
  const body = `Please review @${teammate.name}`;
  const draft = input(body, [ref("user", teammate, body)]);
  const { message: posted } = await post(owner, source.id, draft);
  const editPath = channelPath(source.id) + "/messages/" + posted.id;
  const edit = (body, expectedVersion) => json(editPath, { cookie: owner, method: "PATCH", body: { body, expectedVersion } });
  const updated = "Quick update: " + body;
  const { message: moved } = await edit(updated, 0);
  assert.deepEqual(moved.references, [ref("user", teammate, updated)]);
  assert.equal((await activity(member)).mentions.find(({ messageId }) => messageId === posted.id).body, updated);
  assert.deepEqual((await post(owner, source.id, draft)).message, moved);

  const { message: removed } = await edit("Quick update: please review.", 1);
  assert.deepEqual(removed.references ?? [], []);
  assert.ok(!(await activity(member)).mentions.some(({ messageId }) => messageId === posted.id));
  assert.deepEqual((await post(owner, source.id, draft)).message, removed);
});

test("an older receipt clears edited mentions only through the sequence it acknowledges", async () => {
  const [owner, member] = await signInDemo();
  const source = await createChannel(owner, "workspace");
  const { user: teammate } = await json(chat, { cookie: member });
  const { message: first } = await post(owner, source.id, input("Earlier post"));
  const { message: last } = await post(owner, source.id, input("Later post"));
  await markRead(member, source.id, null, last.sequence);
  for (const posted of [first, last]) {
    const body = `${posted.body} @${teammate.name}`;
    await json(`${channelPath(source.id)}/messages/${posted.id}`, {
      method: "PATCH", cookie: owner, body: { body, references: [ref("user", teammate, body)], expectedVersion: 0 },
    });
  }
  const unread = async () => (await activity(member)).mentions.filter(({ channelId, unread }) => channelId === source.id && unread)
    .map(({ messageId }) => messageId);
  assert.deepEqual(new Set(await unread()), new Set([first.id, last.id]));
  const before = await snapshot(member, source.id);
  assert.deepEqual(await markRead(member, source.id, null, first.sequence), { through: last.sequence });
  assert.deepEqual(await unread(), [last.id]);
  assert.equal((await snapshot(member, source.id)).cursor, before.cursor);
  assert.deepEqual(await markRead(member, source.id, null, last.sequence), { through: last.sequence });
  assert.deepEqual(await unread(), []);
});

test("invalid targets and malformed spans are rejected, and revocation hides an existing mention", async () => {
  const [owner, member] = await signInDemo();
  const privateChannel = await createChannel(owner, "private");
  const general = await createChannel(owner, "workspace");
  const { user: teammate } = await json(chat, { cookie: member });
  const body = `Hello @${teammate.name}`;
  const mention = ref("user", teammate, body);
  await post(owner, privateChannel.id, input(body, [mention]), 422);
  await post(owner, general.id, input(body, [{ ...mention, start: mention.start - 1 }]), 422);
  await post(owner, general.id, input(body, [mention, mention]), 400);
  await post(owner, general.id, input(body, [{ ...mention, end: body.length + 1 }]), 400);
  const privateLabel = `See #${privateChannel.name}`;
  await post(owner, general.id, input(privateLabel, [ref("channel", privateChannel, privateLabel)]), 422);

  const grant = channelPath(privateChannel.id) + "/members/" + teammate.id;
  assert.equal((await request(grant, { cookie: owner, method: "PUT" })).status, 204);
  const publishedBody = `@${teammate.name} see #${privateChannel.name}`;
  const published = input(publishedBody, [ref("user", teammate, publishedBody), ref("channel", privateChannel, publishedBody)]);
  const { message } = await post(owner, privateChannel.id, published);
  assert.ok((await activity(member)).mentions.some(({ messageId }) => messageId === message.id));
  assert.equal((await request(grant, { cookie: owner, method: "DELETE" })).status, 204);
  assert.ok(!(await activity(member)).mentions.some(({ messageId }) => messageId === message.id));
  assert.equal((await request(chat + "/resolve/messages/" + message.id, { cookie: member })).status, 404);
  await post(owner, privateChannel.id, input(body, [mention]), 422);
  assert.equal((await post(owner, privateChannel.id, published)).message.id, message.id, "an accepted send can be retried after the recipient loses access");
});
