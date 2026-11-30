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

async function fixture(t) {
  const [owner, sender] = await signInDemo();
  async function room() {
    const { channel } = await json("/api/chat/channels", { cookie: owner, method: "POST",
      body: { name: `bot-events-${randomUUID().slice(0, 8)}`, visibility: "workspace" } }, 201);
    return channel.id;
  }
  const [channelId, otherId, excludedId] = await Promise.all([room(), room(), room()]);
  const { agent, token } = await json("/api/agents", { cookie: owner, method: "POST",
    body: { name: `Juno ${randomUUID().slice(0, 8)}`, channelIds: [channelId, otherId] } }, 201);
  const path = `/api/agents/${agent.id}`;
  t.after(async () => { assert.equal((await request(path, { method: "DELETE", cookie: owner })).status, 204); });
  function post(channel, body, { threadId = null, mention = false, idempotencyKey = randomUUID() } = {}) {
    const text = mention ? `@${agent.name} ${body}` : body;
    return json(`/api/chat/messages?channelId=${channel}`, { cookie: sender, method: "POST", body: {
      body: text, threadId, idempotencyKey,
      ...(mention && { references: [{ kind: "agent", id: agent.id, start: 0, end: agent.name.length + 1 }] }),
    } }).then(({ message }) => message);
  }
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
