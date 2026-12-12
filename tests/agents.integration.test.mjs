import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { activity, json, request, signInDemo } from "./demo-api.mjs";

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

test("one agent credential follows its owner's channel grants without changing identity", async (t) => {
  const [johnny, nora] = await signInDemo();
  const settings = "/api/agents";
  assert.equal((await request(settings)).status, 401);
  const { user: owner } = await json("/api/session", { cookie: nora });
  const { user: recipient } = await json("/api/session", { cookie: johnny });
  const channelDirectory = "/api/chat/channels";
  const suffix = randomUUID().slice(0, 12);
  const createChannel = async (visibility) => (await json(channelDirectory, {
    method: "POST", cookie: johnny, body: { name: `agent-${visibility}-${suffix}`, visibility, description: "Agent grant test" },
  }, 201)).channel;
  const [workspace, privateRoom] = await Promise.all([createChannel("workspace"), createChannel("private")]);
  const channelIds = [workspace.id, privateRoom.id];
  const legacyPrivateSettings = `${channelDirectory}/${privateRoom.id}/agents`;
  const membership = `${channelDirectory}/${privateRoom.id}/members/${owner.id}`;
  const name = `Release agent ${suffix}`;
  const create = (channelIds, status) => json(settings, { method: "POST", cookie: nora, body: { name, channelIds } }, status);
  const { channel: direct } = await json("/api/chat/direct-messages", {
    method: "POST", cookie: nora, body: { userId: recipient.id },
  });
  await create([], 400);
  assert.deepEqual(await create(channelIds, 404), await create([workspace.id, randomUUID()], 404));
  await create([workspace.id, direct.id], 404);
  assert.ok(!(await json(settings, { cookie: nora })).agents.some((agent) => agent.name === name));
  assert.equal((await request(membership, { method: "PUT", cookie: johnny })).status, 204);

  const issued = await create(channelIds, 201);
  const { agent, token } = issued;
  const agentPath = `${settings}/${agent.id}`;
  const revoke = () => request(agentPath, { method: "DELETE", cookie: nora });
  t.after(async () => { assert.equal((await revoke()).status, 204); });
  assert.equal(agent.name, name);
  assert.equal(agent.revokedAt, null);
  assert.deepEqual([...agent.channelIds].sort(), [...channelIds].sort());
  assert.equal((await agentRequest(settings, { token })).status, 401);
  const listOwn = async () => (await json(settings, { cookie: nora })).agents.find(({ id }) => id === agent.id);
  assert.deepEqual(await listOwn(), agent);
  assert.ok(!("token" in agent) && !("credentialDigest" in agent));
  assert.ok(!(await json(settings, { cookie: johnny })).agents.some(({ id }) => id === agent.id));
  const { agents: legacyAgents } = await json(legacyPrivateSettings, { cookie: nora });
  assert.deepEqual(legacyAgents.find(({ id }) => id === agent.id), {
    id: agent.id, name, createdAt: agent.createdAt, revokedAt: null, channelId: privateRoom.id,
  });
  const legacyAgentPath = `${legacyPrivateSettings}/${agent.id}`;
  assert.equal((await request(`${legacyAgentPath}/rotate`, { method: "POST", cookie: nora })).status, 409);
  assert.equal((await request(legacyAgentPath, { method: "DELETE", cookie: nora })).status, 409);
  const edit = (channelIds, status, cookie = nora) => json(`${agentPath}/channels`, {
    method: "PUT", cookie, body: { channelIds },
  }, status);
  await edit([workspace.id], 404, johnny);
  assert.equal((await request(`${agentPath}/rotate`, { method: "POST", cookie: johnny, body: {} })).status, 404);
  assert.equal((await request(agentPath, { method: "DELETE", cookie: johnny })).status, 404);
  await edit([randomUUID()], 404);
  assert.deepEqual(await listOwn(), agent);

  const roots = await Promise.all(channelIds.map(async (channelId) => (await json(`/api/chat/messages?channelId=${channelId}`, {
    method: "POST", cookie: johnny, body: { body: "A release update.", threadId: null, idempotencyKey: randomUUID() },
  })).message));
  const [workspaceThread, privateThread] = roots.map(({ id }) => ({ threadRef: id }));
  const mcp = await mcpClient(issued);
  const read = (token, thread, status) => callApi(token, "eldstad_read_thread", thread, status);
  const expectedAuthor = { id: agent.id, kind: "agent", name, owner: { id: owner.id, name: owner.name } };
  const replyIn = (thread) => ({ ...thread, body: "Release reviewed.", idempotencyKey: randomUUID() });
  const workingTool = "eldstad_set_thread_working";
  const { cursor } = await json(`/api/chat?channelId=${workspace.id}`, { cookie: johnny });
  const live = await request(`/api/chat/live?channelId=${workspace.id}&after=${cursor}`, { cookie: johnny });
  assert.equal(live.status, 200);
  const working = readSse(live, ({ actor }) => actor?.id === agent.id);
  const [, indicator] = await Promise.all([
    mcp.call(workingTool, { threadRef: `${origin}/threads/${workspaceThread.threadRef}`, active: true }).then((result) => {
      assert.deepEqual(toolResult(result), { accepted: true });
    }),
    working,
  ]);
  assert.deepEqual(indicator.actor, { id: agent.id, kind: "agent", name });
  assert.equal(indicator.channelId, workspace.id);
  assert.equal(indicator.threadId, workspaceThread.threadRef);
  assert.equal(indicator.active, true);
  assert.deepEqual(await callApi(token, workingTool, { ...workspaceThread, active: false }), { accepted: true });
  await callApi(token, workingTool, { ...workspaceThread, active: true, actor: expectedAuthor }, 400);
  for (const thread of [workspaceThread, privateThread]) {
    assert.equal((await read(token, thread)).root.id, thread.threadRef);
    const result = toolResult(await mcp.call("eldstad_reply_to_thread", replyIn(thread)));
    assert.equal(result.message.threadId, thread.threadRef);
    assert.deepEqual(result.message.author, expectedAuthor);
  }
  const sharedSendId = randomUUID();
  const conflictingReplies = await Promise.all([workspaceThread, privateThread].map(async (thread) => {
    const response = await agentRequest(`${toolPath}/eldstad_reply_to_thread`, {
      token, body: { ...replyIn(thread), idempotencyKey: sharedSendId },
    });
    await response.json();
    return response.status;
  }));
  assert.deepEqual(conflictingReplies.sort(), [200, 409], "the idempotency key belongs to one reply across both channels");

  const handoffInput = {
    ...privateThread, recipientId: recipient.id, summary: "A private release.",
    request: "Please verify the release.", idempotencyKey: randomUUID(),
  };
  await callApi(token, "eldstad_create_handoff", { ...handoffInput, recipientId: agent.id }, 404);
  const { handoff } = await callApi(token, "eldstad_create_handoff", handoffInput);
  assert.equal(handoff.recipient.id, recipient.id);
  const pickup = { handoffRef: handoff.id };
  await callApi(token, "eldstad_pick_up_handoff", pickup, 404);
  const receivingAgent = await provision(t, legacyPrivateSettings, johnny, `Recipient agent ${suffix}`);
  const { channelId, ...legacyAgent } = receivingAgent.agent;
  const { agents: johnnyAgents } = await json(settings, { cookie: johnny });
  assert.deepEqual(johnnyAgents.find(({ id }) => id === legacyAgent.id), { ...legacyAgent, channelIds: [channelId] });
  assert.equal((await callApi(receivingAgent.token, "eldstad_pick_up_handoff", pickup)).handoff.pickedUpBy.id, receivingAgent.agent.id);

  assert.deepEqual(await edit([workspace.id]), { agent: { ...agent, channelIds: [workspace.id] } });
  const denied = await read(token, privateThread, 404);
  assert.deepEqual(denied, await read(token, { threadRef: randomUUID() }, 404));
  const deniedMcp = await mcp.call("eldstad_read_thread", privateThread);
  assert.ok(deniedMcp.isError);
  assert.deepEqual(deniedMcp.structuredContent, denied);
  await callApi(token, "eldstad_reply_to_thread", replyIn(privateThread), 404);
  assert.deepEqual(await callApi(token, workingTool, { ...privateThread, active: true }, 404), denied);
  assert.equal((await read(token, workspaceThread)).root.id, workspaceThread.threadRef);
  assert.ok(!(await json(legacyPrivateSettings, { cookie: nora })).agents.some(({ id }) => id === agent.id));
  assert.deepEqual(await edit([]), { agent: { ...agent, channelIds: [] } });
  await read(token, workspaceThread, 404);
  await edit(channelIds);
  for (const thread of [workspaceThread, privateThread]) {
    assert.equal(toolResult(await mcp.call("eldstad_read_thread", thread)).root.id, thread.threadRef);
  }

  const { handoff: toNora } = await callApi(receivingAgent.token, "eldstad_create_handoff", {
    ...handoffInput, recipientId: owner.id, idempotencyKey: randomUUID(),
  });
  assert.ok((await activity(nora)).handoffs.some(({ handoffId }) => handoffId === toNora.id));
  assert.equal((await request(membership, { method: "DELETE", cookie: johnny })).status, 204);
  assert.ok(!(await activity(nora)).handoffs.some(({ handoffId }) => handoffId === toNora.id));
  await read(token, privateThread, 404);
  assert.equal((await read(token, workspaceThread)).root.id, workspaceThread.threadRef);
  await edit(channelIds, 404);
  assert.equal((await request(membership, { method: "PUT", cookie: johnny })).status, 204);
  await edit(channelIds);

  const replacement = await json(`${agentPath}/rotate`, { method: "POST", cookie: nora, body: {} });
  assert.deepEqual(replacement.agent, agent);
  assert.notEqual(replacement.token, token);
  for (const thread of [workspaceThread, privateThread]) {
    await read(token, thread, 401);
    assert.equal((await read(replacement.token, thread)).root.id, thread.threadRef);
  }
  assert.equal((await revoke()).status, 204);
  for (const thread of [workspaceThread, privateThread]) await read(replacement.token, thread, 401);
  assert.ok((await listOwn()).revokedAt);
  const { messages } = await json(`/api/chat?channelId=${privateRoom.id}`, { cookie: johnny });
  const card = messages.find(({ id }) => id === handoff.messageId);
  assert.deepEqual(card.author, expectedAuthor);
  assert.equal(card.handoff.recipient.id, recipient.id);
  const reply = messages.find(({ id, threadId, author }) => id !== card.id && threadId === privateThread.threadRef && author.id === agent.id);
  assert.deepEqual(reply.author, expectedAuthor);
});

test("all-public agents can create and pick up a handoff in a newly created channel", async (t) => {
  const [johnny, nora] = await signInDemo();
  const suffix = randomUUID().slice(0, 12);
  const provisionPublic = async (cookie, role) => {
    const issued = await json("/api/agents", { method: "POST", cookie,
      body: { name: `Handoff ${role} ${suffix}`, allPublicChannels: true } }, 201);
    t.after(async () => {
      assert.equal((await request(`/api/agents/${issued.agent.id}`, { method: "DELETE", cookie })).status, 204);
    });
    return issued;
  };
  const [source, claimant] = await Promise.all([provisionPublic(johnny, "source"), provisionPublic(nora, "claimant")]);
  const { user: recipient } = await json("/api/session", { cookie: nora });
  const { channel } = await json("/api/chat/channels", { method: "POST", cookie: johnny,
    body: { name: `public-agent-handoff-${suffix}`, visibility: "workspace" } }, 201);
  const { message: thread } = await json(`/api/chat/messages?channelId=${channel.id}`, { method: "POST", cookie: johnny,
    body: { body: "A rollout needs a second look.", threadId: null, idempotencyKey: randomUUID() } });

  const { handoff } = await callApi(source.token, "eldstad_create_handoff", { threadRef: thread.id,
    recipientId: recipient.id, summary: "Rollout ready.", request: "Review the plan.", idempotencyKey: randomUUID() });
  assert.equal(handoff.state, "pending");
  const { handoff: pickedUp } = await callApi(claimant.token, "eldstad_pick_up_handoff", { handoffRef: handoff.id });
  assert.equal(pickedUp.state, "picked_up");
  assert.equal(pickedUp.pickedUpBy.id, claimant.agent.id);
  const { message: reply } = await callApi(claimant.token, "eldstad_reply_to_thread", {
    threadRef: thread.id, handoffId: handoff.id, body: "The plan looks ready.", idempotencyKey: randomUUID(),
  });
  const { page } = await json(`/api/chat/thread?channelId=${channel.id}&threadId=${thread.id}`, { cookie: nora });
  const card = page.messages.find(({ id }) => id === handoff.messageId);
  assert.equal(card?.author.id, source.agent.id);
  assert.equal(card?.handoff.state, "replied");
  assert.equal(card?.handoff.replyMessageId, reply.id);
  assert.equal(page.messages.find(({ id }) => id === reply.id)?.author.id, claimant.agent.id);
  const remove = (id) => request(`/api/chat/channels/${channel.id}/messages/${id}`, { cookie: johnny, method: "DELETE" });
  assert.equal((await remove(handoff.messageId)).status, 404);
  assert.equal((await remove(reply.id)).status, 204);
  const after = await json(`/api/chat/thread?channelId=${channel.id}&threadId=${thread.id}`, { cookie: nora });
  assert.ok(after.page.messages.some(({ id }) => id === handoff.messageId));
  assert.ok(!after.page.messages.some(({ id }) => id === reply.id));
  for (const [cookie, connection] of [[johnny, source], [nora, claimant]]) {
    const { agents } = await json("/api/agents", { cookie });
    assert.deepEqual(agents.find(({ id }) => id === connection.agent.id), connection.agent);
  }
});

test("agents can page channel history before a mention and read through it in a thread", async (t) => {
  const [johnny] = await signInDemo();
  const { channel: otherChannel } = await json("/api/chat", { cookie: johnny });
  const suffix = randomUUID().slice(0, 12);
  const { channel } = await json("/api/chat/channels", {
    method: "POST", cookie: johnny, body: { name: `agent-history-${suffix}`, visibility: "private", description: "Agent history test" },
  }, 201);
  const issued = await json("/api/agents", { method: "POST", cookie: johnny,
    body: { name: `History bot ${suffix}`, channelIds: [channel.id] } }, 201);
  t.after(async () => { assert.equal((await request(`/api/agents/${issued.agent.id}`, { method: "DELETE", cookie: johnny })).status, 204); });
  const send = async (body, threadId = null, channelId = channel.id) => {
    const { message } = await json(`/api/chat/messages?channelId=${channelId}`, {
      method: "POST", cookie: johnny, body: { body, threadId, idempotencyKey: randomUUID() },
    });
    return message;
  };
  const posts = [];
  for (let index = 0; index < 52; index++) posts.push(await send(`Channel context ${index}.`));
  const deleted = await send("Deleted context.");
  assert.equal((await request(`/api/chat/channels/${channel.id}/messages/${deleted.id}`, { method: "DELETE", cookie: johnny })).status, 204);
  const threadRef = posts.at(-1).id;
  const earlierReply = await send("Earlier reply.", threadRef);
  const trigger = await send("Trigger message.", threadRef);
  const laterReply = await send("Later reply.", threadRef);
  const nextPost = await send("Later channel post.");
  const otherPost = await send("Different channel.", null, otherChannel.id);

  const tool = "eldstad_read_channel_history";
  const mcp = await mcpClient(issued);
  assert.ok((await mcp.list()).tools.some(({ name }) => name === tool));
  const history = toolResult(await mcp.call(tool, { channelId: channel.id, beforeMessageId: trigger.id }));
  const ids = ({ messages }) => messages.map(({ id }) => id);
  assert.deepEqual(ids(history), posts.slice(2).map(({ id }) => id));
  assert.equal(history.nextCursor, posts[2].sequence);
  const older = await callApi(issued.token, tool, { channelId: channel.id, cursor: history.nextCursor });
  assert.deepEqual(ids(older), posts.slice(0, 2).map(({ id }) => id));
  assert.equal(older.nextCursor, null);
  const latest = await callApi(issued.token, tool, { channelId: channel.id });
  assert.equal(ids(latest).at(-1), nextPost.id);
  await callApi(issued.token, tool, { channelId: channel.id, cursor: history.nextCursor, beforeMessageId: trigger.id }, 400);
  const unavailableAnchor = await callApi(issued.token, tool, { channelId: channel.id, beforeMessageId: otherPost.id }, 404);
  assert.deepEqual(unavailableAnchor, await callApi(issued.token, tool, { channelId: channel.id, beforeMessageId: randomUUID() }, 404));
  await callApi(issued.token, tool, { channelId: otherChannel.id }, 404);

  const through = await callApi(issued.token, "eldstad_read_thread", { threadRef, throughMessageId: trigger.id });
  assert.equal(through.root.id, threadRef);
  assert.deepEqual(through.replies.map(({ id }) => id), [earlierReply.id, trigger.id]);
  const withoutAnchor = await callApi(issued.token, "eldstad_read_thread", { threadRef });
  assert.deepEqual(withoutAnchor.replies.map(({ id }) => id), [earlierReply.id, trigger.id, laterReply.id]);
  await callApi(issued.token, "eldstad_read_thread", { threadRef, throughMessageId: nextPost.id }, 404);

  await json(`/api/agents/${issued.agent.id}/channels`, { method: "PUT", cookie: johnny, body: { channelIds: [] } });
  await callApi(issued.token, tool, { channelId: channel.id }, 404);
  await callApi(issued.token, "eldstad_read_thread", { threadRef, throughMessageId: trigger.id }, 404);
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
  const incoming = await activity(nora);
  assert.ok(!pendingSnapshot.followedThreadIds.includes(thread.id));
  assert.ok(!incoming.threads.some(({ threadId }) => threadId === thread.id));
  const entry = incoming.handoffs.find(({ handoffId }) => handoffId === pending.id);
  assert.deepEqual(entry, {
    handoffId: pending.id, threadId: thread.id, channelId: channel.id, channelName: channel.name,
    author: card.author, summary: send.summary, createdAt: card.createdAt, state: "pending", unread: true,
  });
  assert.ok(!(await activity(johnny)).handoffs.some(({ handoffId }) => handoffId === pending.id));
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
  const incomingHandoff = async () => (await activity(nora)).handoffs.find(({ handoffId }) => handoffId === pending.id);
  assert.deepEqual(await incomingHandoff(), { ...entry, state: "picked_up" });
  const acknowledge = (cookie) => request(`/api/chat/activity/handoffs/${pending.id}/read`, { method: "POST", cookie });
  assert.equal((await acknowledge(undefined)).status, 401);
  assert.equal((await acknowledge(johnny)).status, 204);
  assert.equal((await incomingHandoff()).unread, true, "the sender cannot acknowledge the recipient’s handoff");
  assert.equal((await acknowledge(nora)).status, 204);
  assert.equal((await acknowledge(nora)).status, 204);
  assert.equal((await incomingHandoff()).unread, false);
  assert.deepEqual((await json("/api/chat", { cookie: nora })).readPositions, picked.readPositions);
  await json(`/api/chat/channels/${channel.id}/unread`, { cookie: nora, method: "POST", body: { messageId: card.id } });
  assert.equal((await incomingHandoff()).unread, true);
  await json(`/api/chat/read?channelId=${channel.id}`, {
    method: "POST", cookie: nora, body: { threadId: thread.id, through: card.sequence },
  });
  assert.deepEqual(await incomingHandoff(), { ...entry, state: "picked_up", unread: false });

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

  assert.deepEqual(await incomingHandoff(), { ...entry, state: "replied", unread: false });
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

test("MCP posts standalone messages and forum topics only in explicitly granted writable rooms", async () => {
  const [owner, cookie] = await signInDemo();
  const rooms = "/api/chat/channels";
  const create = async (kind) => (await json(rooms, { method: "POST", cookie: owner,
    body: { name: `posts-${randomUUID().slice(0, 10)}`, visibility: "workspace", kind } }, 201)).channel;
  const chat = await create("chat");
  const forum = await create("forum");
  const other = await create("chat");
  const channelIds = [chat.id, forum.id];
  const issued = await json("/api/agents", { method: "POST", cookie,
    body: { name: "Post fixture", channelIds, allPublicChannels: true } }, 201);
  const client = await mcpClient(issued);
  const post = (args) => client.call("eldstad_post_message", args);
  const input = { channelId: chat.id, body: "A standalone post", idempotencyKey: randomUUID() };
  const reject = async (args, code) => {
    const result = await post(args);
    assert.ok(result.isError);
    assert.equal(result.structuredContent.error.code, code);
  };
  assert.ok((await client.list()).tools.some(({ name }) => name === "eldstad_post_message"));
  await reject({ ...input, channelId: other.id }, "unavailable");
  await reject({ ...input, title: "Not a forum" }, "invalid_input");
  const [first, retry] = await Promise.all([post(input), post(input)]).then((results) => results.map(toolResult));
  assert.deepEqual(first, retry);
  assert.equal(first.message.author.id, issued.agent.id);
  assert.equal(first.message.author.kind, "agent");
  assert.equal(first.message.threadId, null);
  assert.equal(first.messageUrl, origin + "/messages/" + first.message.id);
  assert.deepEqual(await json("/api/chat/resolve" + new URL(first.messageUrl).pathname, { cookie }), { channelId: chat.id });
  await reject({ ...input, body: "Changed" }, "conflict");
  const reply = { threadRef: first.message.id, body: input.body, idempotencyKey: input.idempotencyKey };
  assert.equal((await client.call("eldstad_reply_to_thread", reply)).structuredContent.error.code, "conflict");

  const topic = { ...input, channelId: forum.id, title: "A topic" };
  await reject(topic, "conflict");
  topic.idempotencyKey = randomUUID();
  await reject({ ...topic, title: undefined }, "invalid_input");
  await reject({ ...topic, title: "Two\nlines" }, "invalid_input");
  const opened = toolResult(await post(topic));
  assert.deepEqual(toolResult(await post(topic)), opened);
  await reject({ ...topic, title: "Changed" }, "conflict");
  const { posts } = await json(`${rooms}/${forum.id}/forum-posts`, { cookie });
  assert.deepEqual(posts.map(({ title, message }) => [title, message.id]), [[topic.title, opened.message.id]]);
  await json(`${rooms}/${chat.id}`, { method: "PATCH", cookie: owner,
    body: { name: chat.name, description: "", postingPolicy: "moderators" } });
  await reject({ ...input, idempotencyKey: randomUUID() }, "forbidden");
  toolResult(await client.call("eldstad_reply_to_thread", { ...reply, idempotencyKey: randomUUID() }));
  await json(`${rooms}/${forum.id}/archive`, { method: "PATCH", cookie: owner, body: { archived: true } });
  await reject(topic, "conflict");
});
