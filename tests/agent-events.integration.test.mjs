import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const extension = "io.modelcontextprotocol/events";
const version = "2026-07-28";
const clientInfo = { name: "eldstad-external-bot-test", version: "1.0.0" };
const meta = { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } } };

function exchange(token, method, args = {}, name) {
  const id = randomUUID();
  return request("/mcp", { method: "POST", headers: {
    Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": version, "Mcp-Method": method, ...(name && { "Mcp-Name": name }),
  }, body: { jsonrpc: "2.0", id, method, params: { ...args, _meta: meta } } });
}

async function opened(t, response) {
  if (response.status !== 200) assert.fail(`Expected a stream, received ${response.status}: ${await response.text()}`);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let frames = [];
  const close = () => reader.cancel().catch(() => {});
  t.after(close);
  return {
    close,
    async next() {
      while (true) {
        while (frames.length) {
          const frame = frames.shift();
          const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          if (data) return JSON.parse(data);
        }
        const { value, done } = await reader.read();
        if (done) return;
        frames = (buffered + value).split(/\r?\n\r?\n/);
        buffered = frames.pop();
      }
    },
  };
}

async function rpc(t, token, method, params) {
  const response = await exchange(token, method, params, params?.name);
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    const result = await response.json();
    assert.ok(!result.error, JSON.stringify(result.error));
    return result;
  }
  const stream = await opened(t, response);
  try {
    const result = await stream.next();
    assert.ok(result && !result.error, JSON.stringify(result?.error));
    return result;
  } finally { await stream.close(); }
}

async function event(stream, kind) {
  let frame;
  do { frame = await stream.next(); } while (frame?.method === "notifications/events/heartbeat");
  assert.equal(frame?.method, `notifications/events/${kind}`, JSON.stringify(frame));
  return frame.params;
}

async function watch(t, token, name, args, cursor, maxAgeMs) {
  const stream = await opened(t, await exchange(token, "events/stream", { name, arguments: args, cursor, maxAgeMs }, name));
  return { stream, active: await event(stream, "active") };
}

async function denied(t, token, name, args, cursor) {
  const response = await exchange(token, "events/stream", { name, arguments: args, cursor }, name);
  if (response.headers.get("content-type")?.startsWith("application/json")) return (await response.json()).error;
  const stream = await opened(t, response);
  try { return (await stream.next()).error; } finally { await stream.close(); }
}

async function createChannel(cookie, visibility = "workspace") {
  const { channel } = await json("/api/chat/channels", { cookie, method: "POST",
    body: { name: `bot-events-${randomUUID().slice(0, 8)}`, visibility } }, 201);
  return channel;
}

async function provision(t, cookie, access) {
  const issued = await json("/api/agents", { cookie, method: "POST",
    body: { name: `Juno ${randomUUID().slice(0, 8)}`, ...access } }, 201);
  const path = `/api/agents/${issued.agent.id}`;
  t.after(async () => { assert.equal((await request(path, { method: "DELETE", cookie })).status, 204); });
  return { ...issued, path };
}

function postMessage(cookie, channelId, body, { threadId = null, mention, idempotencyKey = randomUUID() } = {}) {
  const text = mention ? `@${mention.name} ${body}` : body;
  return json(`/api/chat/messages?channelId=${channelId}`, { cookie, method: "POST", body: {
    body: text, threadId, idempotencyKey,
    ...(mention && { references: [{ kind: "agent", id: mention.id, start: 0, end: mention.name.length + 1 }] }),
  } }).then(({ message }) => message);
}

async function callTool(t, token, name, args, errorCode) {
  const { result } = await rpc(t, token, "tools/call", { name, arguments: args });
  const payload = result?.structuredContent;
  if (errorCode) {
    assert.equal(result?.isError, true);
    assert.equal(payload?.error?.code, errorCode);
  } else {
    assert.ok(!result?.isError, JSON.stringify(payload));
    assert.ok(payload, name);
  }
  return payload;
}

async function canMentionAgent(cookie, channelId, agentId) {
  const { agents = [] } = await json(`/api/chat/channels/${channelId}/references`, { cookie });
  return agents.some(({ id }) => id === agentId);
}

async function fixture(t) {
  const [owner, sender] = await signInDemo();
  const [channelId, otherId, excludedId] = (await Promise.all([
    createChannel(owner), createChannel(owner), createChannel(owner),
  ])).map(({ id }) => id);
  const { agent, token, path } = await provision(t, owner, { channelIds: [channelId, otherId] });
  const post = (channel, body, { mention, ...options } = {}) =>
    postMessage(sender, channel, body, { ...options, mention: mention ? agent : undefined });
  return { agent, token, channelId, otherId, excludedId, owner, path, post };
}

test("a bot receives a mention, reads context, resumes channel messages, and replies as itself", async (t) => {
  const { agent, token, channelId, otherId, excludedId, post } = await fixture(t);
  const discovery = await rpc(t, token, "server/discover");
  assert.ok(discovery.result?.capabilities.extensions[extension]);
  const catalog = await rpc(t, token, "events/list");
  assert.deepEqual(catalog.result?.events.map(({ name, delivery }) => [name, delivery]), [
    ["agent.mentioned", ["push"]], ["message.created", ["push"]],
  ]);
  assert.equal((await denied(t, token, "message.created", { channelId: excludedId }, null))?.code, -32024);
  assert.equal((await denied(t, token, "agent.mentioned", { channelIds: [channelId, excludedId] }, null))?.code, -32024);

  const before = await post(channelId, "Context the bot should read.");
  const mentions = await watch(t, token, "agent.mentioned", { channelIds: [channelId] }, null);
  const allMentions = await watch(t, token, "agent.mentioned", {}, null);
  const elsewhere = await post(otherId, "Please answer here too.", { mention: true });
  const idempotencyKey = randomUUID();
  const trigger = await post(channelId, "Summarize the channel.", { mention: true, idempotencyKey });
  assert.equal((await post(channelId, "Summarize the channel.", { mention: true, idempotencyKey })).id, trigger.id);
  const mention = await event(mentions.stream, "event");
  assert.equal(mention.name, "agent.mentioned");
  assert.deepEqual(mention.data, { channelId, messageId: trigger.id, threadId: trigger.id,
    requesterId: trigger.author.id, channelCursor: mention.data.channelCursor });
  assert.equal((await event(allMentions.stream, "event")).data.messageId, elsewhere.id);
  assert.equal((await event(allMentions.stream, "event")).eventId, mention.eventId);
  assert.equal((await denied(t, token, "message.created", { channelId: otherId }, mention.data.channelCursor))?.code, -32602);

  const followup = await post(channelId, "Include this message sent before the bot subscribed.", { threadId: trigger.id });
  const history = await rpc(t, token, "tools/call", { name: "eldstad_read_channel_history",
    arguments: { channelId, beforeMessageId: trigger.id } });
  assert.deepEqual(history.result?.structuredContent.messages.map(({ id }) => id), [before.id]);

  const messages = await watch(t, token, "message.created", { channelId }, mention.data.channelCursor);
  const replay = await event(messages.stream, "event");
  assert.deepEqual(replay.data, { channelId, messageId: followup.id, threadId: trigger.id, body: followup.body,
    authorId: followup.author.id, authorKind: "person", isThreadReply: true });
  await messages.stream.close();
  const offline = await post(channelId, "Include this message sent during a disconnect.");
  const resumed = await watch(t, token, "message.created", { channelId }, replay.cursor);
  assert.equal((await event(resumed.stream, "event")).data.messageId, offline.id);

  const replyArgs = { threadRef: trigger.id, body: "Here is the summary.", idempotencyKey: randomUUID() };
  const reply = await rpc(t, token, "tools/call", { name: "eldstad_reply_to_thread", arguments: replyArgs });
  const posted = reply.result?.structuredContent.message;
  assert.equal(posted?.author.id, agent.id);
  const own = await event(resumed.stream, "event");
  assert.equal(own.data.messageId, posted.id);
  assert.equal(own.data.authorKind, "agent");
  const retried = await rpc(t, token, "tools/call", { name: "eldstad_reply_to_thread", arguments: replyArgs });
  assert.equal(retried.result?.structuredContent.message.id, posted.id);

  const lastMention = await post(channelId, "Check deduplication.", { mention: true });
  assert.equal((await event(mentions.stream, "event")).data.messageId, lastMention.id);
  await mentions.stream.close();
  const recovered = await watch(t, token, "agent.mentioned", { channelIds: [channelId] }, mentions.active.cursor);
  assert.equal((await event(recovered.stream, "event")).eventId, mention.eventId);
});

test("simultaneous mentions in different channels both reach the bot", async (t) => {
  const { token, channelId, otherId, post } = await fixture(t);
  const mentions = await watch(t, token, "agent.mentioned", {}, null);
  for (let pair = 0; pair < 6; pair++) {
    const messages = await Promise.all([
      post(channelId, "Please review the update here.", { mention: true }),
      post(otherId, "Please review the update there.", { mention: true }),
    ]);
    const delivered = [await event(mentions.stream, "event"), await event(mentions.stream, "event")];
    assert.deepEqual(new Set(delivered.map(({ data }) => data.messageId)), new Set(messages.map(({ id }) => id)));
  }
});

test("grant removal closes the channel stream and filters old mentions on replay", async (t) => {
  const { token, channelId, otherId, owner, path, post } = await fixture(t);
  const all = await watch(t, token, "agent.mentioned", {}, null);
  const selected = await watch(t, token, "agent.mentioned", { channelIds: [channelId, otherId] }, null);
  const channel = await watch(t, token, "message.created", { channelId }, null);
  const inaccessible = await post(channelId, "This mention will be revoked.", { mention: true });
  assert.equal((await event(all.stream, "event")).data.messageId, inaccessible.id);
  assert.equal((await event(selected.stream, "event")).data.messageId, inaccessible.id);
  assert.equal((await event(channel.stream, "event")).data.messageId, inaccessible.id);
  await json(`${path}/channels`, { cookie: owner, method: "PUT", body: { channelIds: [otherId] } });
  assert.equal((await event(channel.stream, "terminated")).error.code, -32024);
  assert.equal((await event(selected.stream, "terminated")).error.code, -32024);
  assert.equal((await denied(t, token, "agent.mentioned", { channelIds: [channelId, otherId] }, selected.active.cursor))?.code, -32024);
  const accessible = await post(otherId, "This mention is still visible.", { mention: true });
  assert.equal((await event(all.stream, "event")).data.messageId, accessible.id);
  const replayed = await watch(t, token, "agent.mentioned", {}, all.active.cursor);
  assert.equal((await event(replayed.stream, "event")).data.messageId, accessible.id);

  const fromNow = await watch(t, token, "agent.mentioned", {}, all.active.cursor, 0);
  assert.equal(fromNow.active.truncated, true);
  const live = await post(otherId, "A live event after bounded replay.", { mention: true });
  assert.equal((await event(fromNow.stream, "event")).data.messageId, live.id);
  assert.equal((await event(all.stream, "event")).data.messageId, live.id);
  await fromNow.stream.close();

  const rotated = await json(`${path}/rotate`, { cookie: owner, method: "POST" });
  assert.equal((await event(all.stream, "terminated")).error.code, -32024);
  const afterRotation = await watch(t, rotated.token, "agent.mentioned", {}, all.active.cursor);
  assert.equal((await event(afterRotation.stream, "event")).data.messageId, accessible.id);
});

test("all public channels includes future public rooms until the bot owner changes scope", async (t) => {
  const [sender, owner] = await signInDemo();
  const existing = await createChannel(sender);
  const { agent, token, path } = await provision(t, owner, { allPublicChannels: true });
  assert.equal(agent.allPublicChannels, true);
  assert.deepEqual(agent.channelIds, []);
  assert.equal(await canMentionAgent(sender, existing.id, agent.id), true);
  const mentions = await watch(t, token, "agent.mentioned", {}, null);

  const future = await createChannel(sender);
  assert.equal(await canMentionAgent(sender, future.id, agent.id), true);
  const earlier = await postMessage(sender, future.id, "An update from before the mention.");
  const trigger = await postMessage(sender, future.id, "Please review the update.", { mention: agent });
  const mention = await event(mentions.stream, "event");
  assert.equal(mention.data.channelId, future.id);
  assert.equal(mention.data.messageId, trigger.id);

  const history = await callTool(t, token, "eldstad_read_channel_history", { channelId: future.id, beforeMessageId: trigger.id });
  assert.deepEqual(history.messages.map(({ id }) => id), [earlier.id]);
  const thread = await callTool(t, token, "eldstad_read_thread", { threadRef: trigger.id });
  assert.equal(thread.root.id, trigger.id);
  const messages = await watch(t, token, "message.created", { channelId: future.id }, mention.data.channelCursor);
  const { message: posted } = await callTool(t, token, "eldstad_reply_to_thread", {
    threadRef: trigger.id, body: "Reviewed.", idempotencyKey: randomUUID(),
  });
  assert.equal(posted.author.id, agent.id);
  assert.equal((await event(messages.stream, "event")).data.messageId, posted.id);
  const { agents } = await json("/api/agents", { cookie: owner });
  assert.deepEqual(agents.find(({ id }) => id === agent.id), agent);

  const { agent: narrowed } = await json(`${path}/channels`, { cookie: owner, method: "PUT",
    body: { allPublicChannels: false, channelIds: [existing.id] } });
  assert.equal(narrowed.id, agent.id);
  assert.equal(narrowed.allPublicChannels, undefined);
  assert.deepEqual(narrowed.channelIds, [existing.id]);
  assert.equal((await event(messages.stream, "terminated")).error.code, -32024);
  await callTool(t, token, "eldstad_read_thread", { threadRef: trigger.id }, "unavailable");
  assert.equal(await canMentionAgent(sender, future.id, agent.id), false);
  const { page } = await json(`/api/chat/thread?channelId=${future.id}&threadId=${trigger.id}`, { cookie: sender });
  assert.equal(page.messages.find(({ id }) => id === posted.id)?.author.id, agent.id);

  const stillAllowed = await postMessage(sender, existing.id, "An explicitly granted channel still works.", { mention: agent });
  assert.equal((await event(mentions.stream, "event")).data.messageId, stillAllowed.id);
});

test("all public channels excludes private rooms, DMs and archived rooms from automatic access", async (t) => {
  const [sender, owner] = await signInDemo();
  const publicRoom = await createChannel(sender);
  const privateRoom = await createChannel(sender, "private");
  const { user: member } = await json("/api/session", { cookie: owner });
  const membership = `/api/chat/channels/${privateRoom.id}/members/${member.id}`;
  assert.equal((await request(membership, { cookie: sender, method: "PUT" })).status, 204);
  const { channel: direct } = await json("/api/chat/direct-messages", { cookie: sender, method: "POST", body: { userId: member.id } });
  await json("/api/agents", { cookie: owner, method: "POST", body: { name: "Unscoped bot" } }, 400);

  const { agent, token, path } = await provision(t, owner, { allPublicChannels: true, channelIds: [] });
  for (const room of [privateRoom, direct]) {
    assert.equal(await canMentionAgent(sender, room.id, agent.id), false);
    await callTool(t, token, "eldstad_post_message", { channelId: room.id, body: "Blocked", idempotencyKey: randomUUID() }, "unavailable");
    const root = await postMessage(sender, room.id, "Outside the automatic grant.");
    await callTool(t, token, "eldstad_read_thread", { threadRef: root.id }, "unavailable");
    await callTool(t, token, "eldstad_read_channel_history", { channelId: room.id }, "unavailable");
    assert.equal((await denied(t, token, "message.created", { channelId: room.id }, null))?.code, -32024);
  }

  const { agent: expanded } = await json(`${path}/channels`, { cookie: owner, method: "PUT",
    body: { allPublicChannels: true, channelIds: [privateRoom.id] } });
  assert.deepEqual(expanded, { ...agent, channelIds: [privateRoom.id] });
  assert.equal(await canMentionAgent(sender, privateRoom.id, agent.id), true);
  const privatePost = { channelId: privateRoom.id, body: "Explicit access", idempotencyKey: randomUUID() };
  assert.equal((await callTool(t, token, "eldstad_post_message", privatePost)).message.author.id, agent.id);
  const privateMessages = await watch(t, token, "message.created", { channelId: privateRoom.id }, null);
  const privateMessage = await postMessage(sender, privateRoom.id, "This room was explicitly granted.", { mention: agent });
  assert.equal((await event(privateMessages.stream, "event")).data.messageId, privateMessage.id);
  assert.equal((await request(membership, { cookie: sender, method: "DELETE" })).status, 204);
  assert.equal((await event(privateMessages.stream, "terminated")).error.code, -32024);
  assert.equal(await canMentionAgent(sender, privateRoom.id, agent.id), false);
  await callTool(t, token, "eldstad_post_message", privatePost, "unavailable");
  await callTool(t, token, "eldstad_read_thread", { threadRef: privateMessage.id }, "unavailable");
  assert.equal(await canMentionAgent(sender, publicRoom.id, agent.id), true);

  const root = await postMessage(sender, publicRoom.id, "The original credential retains public access.", { mention: agent });
  const publicMessages = await watch(t, token, "message.created", { channelId: publicRoom.id }, null);
  const archive = `/api/chat/channels/${publicRoom.id}/archive`;
  await json(archive, { cookie: sender, method: "PATCH", body: { archived: true } });
  assert.equal((await event(publicMessages.stream, "terminated")).error.code, -32024);
  await callTool(t, token, "eldstad_read_thread", { threadRef: root.id }, "unavailable");
  await json(archive, { cookie: sender, method: "PATCH", body: { archived: false } });
  assert.equal((await callTool(t, token, "eldstad_read_thread", { threadRef: root.id })).root.id, root.id);
});
