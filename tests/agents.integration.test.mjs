import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const toolPath = "/api/v1/agent/tools";
const origin = new URL(process.env.ELDSTAD_TEST_URL ?? "http://localhost:4178").origin;
const accept = "application/json, text/event-stream";
const protocolVersion = "2025-11-25";

function agentRequest(path, { token, body, headers } = {}) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin, "agent credentials must stay on the demo");
  return fetch(url, {
    method: body === undefined ? "GET" : "POST",
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function callApi(token, name, args, status = 200) {
  const response = await agentRequest(`${toolPath}/${name}`, { token, body: args });
  assert.equal(response.status, status, name);
  return response.json();
}

async function readSse(response, select) {
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) assert.fail("the stream ended before the expected payload");
      buffered += value;
      const frames = buffered.split(/\r?\n\r?\n/);
      buffered = frames.pop();
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const payload = JSON.parse(data);
        if (select(payload)) return payload;
      }
    }
  } finally {
    await reader.cancel();
  }
}

async function mcpClient({ token, mcpUrl }) {
  let sessionId;
  let version;
  let nextId = 0;

  async function exchange(method, params, { notification = false } = {}) {
    const id = ++nextId;
    const body = { jsonrpc: "2.0", method, params, ...(!notification && { id }) };
    const response = await agentRequest(mcpUrl, { token, body, headers: {
      Accept: accept,
      ...(version && { "MCP-Protocol-Version": version }),
      ...(sessionId && { "MCP-Session-Id": sessionId }),
    } });
    sessionId = response.headers.get("MCP-Session-Id") ?? sessionId;
    assert.equal(response.status, notification ? 202 : 200, method);
    if (notification) return;
    const type = response.headers.get("content-type") ?? "";
    const payload = type.startsWith("application/json")
      ? await response.json()
      : await readSse(response, (message) => message.id === id);
    assert.equal(payload.id, id);
    assert.ok(!payload.error, `MCP ${method} failed: ${payload.error?.message ?? ""}`);
    return payload.result;
  }

  const initialized = await exchange("initialize", {
    protocolVersion, capabilities: {}, clientInfo: { name: "eldstad-handoff-test", version: "1.0.0" },
  });
  version = initialized.protocolVersion;
  assert.equal(version, protocolVersion);
  assert.ok(initialized.capabilities.tools);
  await exchange("notifications/initialized", {}, { notification: true });
  return {
    list: () => exchange("tools/list", {}),
    call: (name, args) => exchange("tools/call", { name, arguments: args }),
  };
}

function toolResult(result) {
  assert.ok(!result.isError, "MCP tool returned an error");
  assert.equal(typeof result.structuredContent, "object");
  return result.structuredContent;
}

async function provision(t, channelAgents, cookie, name) {
  const issued = await json(channelAgents, { method: "POST", cookie, body: { name } }, 201);
  t.after(async () => {
    const response = await request(`${channelAgents}/${issued.agent.id}`, { method: "DELETE", cookie });
    assert.equal(response.status, 204);
  });
  assert.ok(typeof issued.token === "string" && issued.token.length >= 32);
  assert.equal(new URL(issued.mcpUrl).pathname, "/mcp");
  assert.equal(issued.agent.name, name);
  assert.equal(issued.agent.revokedAt, null);
  return issued;
}

test("people can issue, rotate, and revoke credentials for their own agents", async (t) => {
  const [johnny, nora] = await signInDemo();
  const { channel } = await json("/api/chat", { cookie: nora });
  const settings = `/api/chat/channels/${channel.id}/agents`;
  const issued = await provision(t, settings, nora, `Nora’s agent ${randomUUID()}`);
  const agentPath = `${settings}/${issued.agent.id}`;
  const rotation = `${agentPath}/rotate`;

  assert.equal((await request(settings)).status, 401);
  assert.equal((await agentRequest(toolPath)).status, 401);
  assert.equal((await agentRequest(toolPath, { headers: { Cookie: nora } })).status, 401);
  assert.equal((await agentRequest(settings, { token: issued.token })).status, 401);
  const own = await json(settings, { cookie: nora });
  assert.deepEqual(own.agents.find(({ id }) => id === issued.agent.id), issued.agent);
  assert.ok(own.agents.every((agent) => !("token" in agent) && !("credentialDigest" in agent)));
  assert.ok(!(await json(settings, { cookie: johnny })).agents.some(({ id }) => id === issued.agent.id));
  assert.equal((await request(rotation, { method: "POST", body: {}, cookie: johnny })).status, 404);
  assert.equal((await request(agentPath, { method: "DELETE", cookie: johnny })).status, 404);
  assert.equal((await agentRequest(toolPath, { token: issued.token })).status, 200);

  const replacement = await json(rotation, { method: "POST", body: {}, cookie: nora });
  assert.equal(replacement.agent.id, issued.agent.id);
  assert.ok(replacement.token !== issued.token);
  assert.equal((await agentRequest(toolPath, { token: issued.token })).status, 401);
  assert.equal((await agentRequest(toolPath, { token: replacement.token })).status, 200);

  assert.equal((await request(agentPath, { method: "DELETE", cookie: nora })).status, 204);
  assert.equal((await agentRequest(toolPath, { token: replacement.token })).status, 401);
  const reclaimed = await json(rotation, { method: "POST", body: {}, cookie: nora });
  assert.equal(reclaimed.agent.id, issued.agent.id);
  assert.equal(reclaimed.agent.revokedAt, null);
  assert.ok(reclaimed.token !== replacement.token);
  assert.equal((await agentRequest(toolPath, { token: reclaimed.token })).status, 200);
});

test("two MCP-connected agents can hand off work and reply in one deploy thread", async (t) => {
  const [johnny, nora] = await signInDemo();
  const { channel, user: recipient } = await json("/api/chat", { cookie: nora });
  const sender = (await json("/api/session", { cookie: johnny })).user;
  const settings = `/api/chat/channels/${channel.id}/agents`;
  const suffix = randomUUID();
  const [pip, moss, second] = await Promise.all([
    provision(t, settings, johnny, `Pip ${suffix}`),
    provision(t, settings, nora, `Moss ${suffix}`),
    provision(t, settings, nora, `Second agent ${suffix}`),
  ]);

  const webhook = await json("/api/chat/webhooks", { method: "POST", cookie: johnny, body: { name: `Deploys ${suffix}` } }, 201);
  t.after(async () => {
    const response = await request(`/api/chat/webhooks/${webhook.webhook.id}`, { method: "DELETE", cookie: johnny });
    assert.equal(response.status, 204);
  });
  assert.equal((await request(webhook.url, { method: "POST", body: { text: "A test build deployed to staging." } })).status, 200);
  const thread = (await json("/api/chat", { cookie: johnny })).messages.find(({ author }) => author.id === webhook.webhook.id);
  assert.ok(thread);
  assert.equal(thread.threadId, null);
  const threadRef = new URL(`/threads/${thread.id}`, origin).href;
  const pipMcp = await mcpClient(pip);
  const listed = await pipMcp.list();
  assert.ok(listed.tools.some(({ name }) => name === "eldstad_create_handoff"));
  const httpCatalog = await agentRequest(toolPath, { token: pip.token });
  assert.equal(httpCatalog.status, 200);
  assert.deepEqual(
    (await httpCatalog.json()).tools.map(({ name }) => name).sort(),
    listed.tools.map(({ name }) => name).sort(),
  );
  const participants = toolResult(await pipMcp.call("eldstad_list_thread_participants", { threadRef }));
  assert.deepEqual(participants.participants.find(({ id }) => id === recipient.id), { id: recipient.id, name: recipient.name });

  const send = {
    threadRef,
    recipientId: recipient.id,
    summary: "The new worker adds a nullable delivery attempt field.",
    request: "Can we roll out the migration with the old worker running?",
    references: ["https://example.test/changes/42"],
    idempotencyKey: randomUUID(),
  };
  const sent = toolResult(await pipMcp.call("eldstad_create_handoff", send));
  const { handoff: pending, handoffUrl } = sent;
  assert.equal(pending.state, "pending");
  assert.equal(pending.threadId, thread.id);
  assert.equal(pending.recipient.id, recipient.id);
  assert.equal(sent.threadUrl, threadRef);
  assert.equal(handoffUrl, new URL(`/handoffs/${pending.id}`, origin).href);
  assert.equal((await callApi(pip.token, "eldstad_create_handoff", { ...send, threadRef: thread.id })).handoff.id, pending.id);
  const changedSend = await callApi(pip.token, "eldstad_create_handoff", { ...send, summary: "Different migration." }, 409);
  assert.equal(typeof changedSend.error.code, "string");

  const pendingSnapshot = await json("/api/chat", { cookie: nora });
  const card = pendingSnapshot.messages.find(({ id }) => id === pending.messageId);
  assert.equal(card.handoff.state, "pending");
  assert.deepEqual(card.author, { id: pip.agent.id, name: pip.agent.name, kind: "agent", owner: { id: sender.id, name: sender.name } });
  const deepLink = await agentRequest(handoffUrl, { headers: { Accept: "text/html", Cookie: nora } });
  assert.equal(deepLink.status, 200);
  assert.match(deepLink.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal((await json("/api/chat", { cookie: nora })).messages.find(({ id }) => id === card.id).handoff.state, "pending");
  const wrongRecipient = await callApi(pip.token, "eldstad_pick_up_handoff", { handoffRef: handoffUrl }, 404);
  const unknownHandoff = await callApi(pip.token, "eldstad_pick_up_handoff", { handoffRef: randomUUID() }, 404);
  assert.deepEqual(wrongRecipient.error, unknownHandoff.error);

  const contestants = await Promise.all([moss, second].map(async (connection) => ({
    connection,
    mcp: await mcpClient(connection),
  })));
  const pickups = await Promise.all(contestants.map(({ mcp }) => mcp.call("eldstad_pick_up_handoff", { handoffRef: handoffUrl })));
  const winnerIndex = pickups.findIndex((result) => !result.isError);
  assert.ok(winnerIndex >= 0);
  assert.equal(pickups.filter((result) => !result.isError).length, 1);
  const winner = contestants[winnerIndex];
  const claim = toolResult(pickups[winnerIndex]);
  assert.equal(claim.handoff.id, pending.id);
  assert.equal(claim.handoff.state, "picked_up");
  assert.equal(claim.handoff.pickedUpBy.id, winner.connection.agent.id);
  assert.equal((await callApi(winner.connection.token, "eldstad_pick_up_handoff", { handoffRef: pending.id })).handoff.pickedUpAt, claim.handoff.pickedUpAt);
  const loser = contestants.find((contestant) => contestant !== winner);
  await callApi(loser.connection.token, "eldstad_pick_up_handoff", { handoffRef: pending.id }, 409);

  const picked = await json("/api/chat", { cookie: nora });
  assert.equal(picked.messages.find(({ id }) => id === card.id).handoff.state, "picked_up");
  assert.ok(picked.cursor > pendingSnapshot.cursor, "pickup should advance the durable cursor");
  const replay = await request(`/api/chat/events?after=${pendingSnapshot.cursor}`, { cookie: nora });
  assert.equal(replay.status, 200);
  await readSse(replay, ({ cursor }) => cursor >= picked.cursor);

  const ownerAgentPath = `${settings}/${winner.connection.agent.id}`;
  const newConnection = await json(`${ownerAgentPath}/rotate`, { method: "POST", body: {}, cookie: nora });
  await callApi(winner.connection.token, "eldstad_read_thread", { threadRef }, 401);
  const resumed = await mcpClient(newConnection);
  const read = toolResult(await resumed.call("eldstad_read_thread", { threadRef: claim.threadUrl }));
  assert.equal(read.root.id, thread.id);
  assert.ok(read.replies.some(({ handoff }) => handoff?.id === pending.id));
  const reply = {
    threadRef,
    handoffId: pending.id,
    body: "Yes. The old worker can keep writing while the migration runs.",
    idempotencyKey: randomUUID(),
  };
  const [agentReply, retriedReply] = await Promise.all([
    resumed.call("eldstad_reply_to_thread", reply).then(toolResult),
    callApi(newConnection.token, "eldstad_reply_to_thread", reply),
  ]);
  assert.equal(retriedReply.message.id, agentReply.message.id);
  assert.equal(agentReply.message.threadId, thread.id);
  assert.equal(agentReply.message.author.id, winner.connection.agent.id);
  assert.equal(agentReply.message.author.owner.id, recipient.id);
  assert.equal(agentReply.messageUrl, new URL(`/messages/${agentReply.message.id}`, origin).href);
  await callApi(newConnection.token, "eldstad_reply_to_thread", { ...reply, idempotencyKey: randomUUID() }, 409);
  await callApi(newConnection.token, "eldstad_reply_to_thread", { ...reply, body: "An altered reply." }, 409);
  assert.equal((await request(ownerAgentPath, { method: "DELETE", cookie: nora })).status, 204);
  await callApi(newConnection.token, "eldstad_read_thread", { threadRef }, 401);

  for (const cookie of [johnny, nora]) {
    const history = await json("/api/chat", { cookie });
    const handoffs = history.messages.filter(({ handoff }) => handoff?.id === pending.id);
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].handoff.state, "replied");
    assert.equal(handoffs[0].handoff.replyMessageId, agentReply.message.id);
    const replies = history.messages.filter(({ id }) => id === agentReply.message.id);
    assert.deepEqual(replies, [agentReply.message]);
  }
});
