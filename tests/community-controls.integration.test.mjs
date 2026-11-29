import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

const url = process.env.ELDSTAD_COMMUNITY_TEST_URL;
const setupToken = process.env.ELDSTAD_COMMUNITY_TEST_SETUP_TOKEN;
const settingsPath = "/api/workspace/settings";
const channelsPath = "/api/chat/channels";
const directMessages = "/api/chat/direct-messages";

test("Community safeguards restrict member actions, integrations, and concurrent posting", {
  skip: !url && !setupToken && "Configure an empty disposable loopback workspace.",
  timeout: 45_000,
}, async () => {
  assert.ok(url && setupToken, "both community test variables are required");
  const base = new URL(url);
  assert.match(base.protocol, /^https?:$/);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
  assert.equal(base.href, `${base.origin}/`);

  async function request(path, { method = "GET", cookie, bearer, body } = {}, expected = 200) {
    const target = new URL(path, base);
    assert.equal(target.origin, base.origin);
    const file = Buffer.isBuffer(body);
    const response = await fetch(target, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Origin: base.origin,
        ...(cookie && { Cookie: cookie }),
        ...(bearer && { Authorization: `Bearer ${bearer}` }),
        ...(body !== undefined && { "Content-Type": file ? "application/octet-stream" : "application/json" }),
        ...(file && { "X-Eldstad-Filename": "sample.txt" }),
      },
      body: body === undefined || file ? body : JSON.stringify(body),
    });
    if (expected !== null) assert.equal(response.status, expected, `${method} ${target.pathname}`);
    return response;
  }

  const json = async (path, options, status) => (await request(path, options, status)).json();
  const post = (path, cookie, body, status) => json(path, { method: "POST", cookie, body }, status);
  const account = (name) => ({ name, email: `${name.toLowerCase()}@example.test`, password: randomBytes(24).toString("hex") });

  async function signIn({ email, password }) {
    const response = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    await response.body?.cancel();
    return { cookie, id: (await json("/api/session", { cookie })).user.id };
  }

  const state = await json("/api/session");
  assert.equal(state.demo, false);
  assert.equal(state.setupRequired, true);
  const ownerAccount = account("Owner");
  await post("/api/workspace/setup", undefined, { ...ownerAccount, token: setupToken, workspaceName: "Community" }, 201);
  const owner = await signIn(ownerAccount);

  async function join(person) {
    const invitation = await post("/api/workspace/invites", owner.cookie, { email: person.email }, 201);
    await post("/api/workspace/join", undefined, { ...person, token: new URL(invitation.url).hash.slice(1) }, 201);
    return signIn(person);
  }

  const member = await join(account("Member"));
  const sender = await join(account("Sender"));
  const setup = await json(settingsPath, owner);
  assert.equal(setup.workspace.communityMode, undefined);
  const { defaultChannelId: general, workspace: { name } } = setup;
  const switchMode = (enabled, account = owner, status = 200) => json(settingsPath, {
    method: "PATCH", cookie: account.cookie, body: { name, defaultChannelId: general, communityMode: enabled },
  }, status);
  const writePath = (channelId) => `/api/chat/messages?channelId=${channelId}`;
  const send = (person, channelId, body, fields = {}, status = 200) => post(writePath(channelId), person.cookie, {
    idempotencyKey: randomUUID(), threadId: null, body, ...fields,
  }, status);

  const { channel: second } = await post(channelsPath, owner.cookie, { name: "help", visibility: "workspace" }, 201);
  const { channel: privateRoom } = await post(channelsPath, owner.cookie, { name: "staff", visibility: "private" }, 201);
  const sharePath = `${channelsPath}/${privateRoom.id}/share`;
  await post(sharePath, owner.cookie, undefined, 201);
  await switchMode(true, owner, 409);
  await request(sharePath, { method: "DELETE", cookie: owner.cookie }, 204);
  const webhookPath = `/api/chat/webhooks?channelId=${general}`;
  const existingWebhook = await post(webhookPath, owner.cookie, { name: "Existing webhook" }, 201);
  const existingAgent = await post("/api/agents", member.cookie, { name: "Existing agent", channelIds: [general] }, 201);
  const { channel: emptyDm } = await post(directMessages, member.cookie, { userId: sender.id });

  await switchMode(true, member, 403);
  assert.equal((await switchMode(true)).workspace.communityMode, true);
  const directory = await json(channelsPath, member);
  assert.equal(directory.workspace.communityMode, true);
  assert.equal(directory.canCreateChannel, false);
  const chat = await json("/api/chat", owner);
  assert.equal(chat.channel.canShare, false);
  assert.equal(chat.channel.canManageWebhooks, false);

  await post(channelsPath, member.cookie, { name: "spam", visibility: "workspace" }, 403);
  await post("/api/chat/channel-groups", member.cookie, { name: "Spam" }, 403);
  await post(directMessages, member.cookie, { userId: owner.id }, 403);
  await post(directMessages, member.cookie, { userIds: [owner.id, sender.id] }, 403);
  await send(member, emptyDm.id, "Existing empty DMs cannot bypass the check", {}, 403);
  const { channel: staffDm } = await post(directMessages, owner.cookie, { userId: member.id });
  await send(member, staffDm.id, "Staff must send first", {}, 403);
  await send(owner, staffDm.id, "Welcome to the community");
  await send(member, staffDm.id, "Thanks for reaching out");
  assert.equal((await post(directMessages, member.cookie, { userId: owner.id })).channel.id, staffDm.id);

  await send(member, general, "Read https://example.test", {}, 403);
  await send(member, general, "[Resource](https:example.test)", {}, 403);
  await send(member, general, "@Ownerhttps://example.test", {
    references: [{ kind: "user", id: owner.id, start: 0, end: 6 }],
  }, 403);
  await send(member, general, "@staff", { references: [{ kind: "role", id: randomUUID(), start: 0, end: 6 }] }, 403);
  await send(member, general, "@a @b @c @d", {
    references: ["a", "b", "c", "d"].map((id, index) => ({ kind: "user", id, start: index * 3, end: index * 3 + 2 })),
  }, 403);
  const { message: hello } = await send(member, general, "Hello community");
  await json(`${channelsPath}/${general}/messages/${hello.id}`, { method: "PATCH", cookie: member.cookie,
    body: { body: "https://example.test", expectedVersion: 0 } }, 403);
  await json(`${channelsPath}/${general}/messages/${hello.id}`, { method: "PATCH", cookie: member.cookie,
    body: { body: "[Resource](https:/example.test:8443/?q=1)", expectedVersion: 0 } }, 403);
  assert.equal((await send(owner, general, "Staff resource https://example.test")).message.body,
    "Staff resource https://example.test");
  await request(`${channelsPath}/${general}/attachments/${randomUUID()}`, {
    method: "PUT", cookie: member.cookie, body: Buffer.from("example"),
  }, 403);

  await post("/api/agents", member.cookie, { name: "New agent", channelIds: [general] }, 403);
  await request("/api/v1/agent/tools", { bearer: existingAgent.token }, 401);
  const staffAgent = await post("/api/agents", owner.cookie, { name: "Staff agent", channelIds: [general] }, 201);
  await request("/api/v1/agent/tools", { bearer: staffAgent.token });
  await post(webhookPath, owner.cookie, { name: "New webhook" }, 403);
  await request(existingWebhook.url, { method: "POST", body: { text: "Existing webhook cannot send" } }, 403);
  await post(sharePath, owner.cookie, undefined, 403);
  await post(`${channelsPath}/${privateRoom.id}/federation`, owner.cookie, { peerId: randomUUID(), memberIds: [] }, 403);
  await post("/api/federation/channels", owner.cookie, { url: "https://example.test/share#some-invitation" }, 403);
  assert.equal((await json("/api/personal-agent", sender)).available, false);

  const { message: thread } = await send(owner, general, "A thread for the rate-limited replies");
  await send(sender, general, "Invalid thread", { threadId: randomUUID() }, 404);
  const attempts = Array.from({ length: 10 }, (_, index) => {
    const channelId = index % 2 ? general : second.id;
    return { channelId, payload: { idempotencyKey: randomUUID(), threadId: index % 2 ? thread.id : null, body: `Message ${index}` } };
  });
  const results = await Promise.all(attempts.map(({ channelId, payload }) =>
    request(writePath(channelId), { method: "POST", cookie: sender.cookie, body: payload }, null)));
  assert.deepEqual(results.map(({ status }) => status).sort(), [...Array(8).fill(200), 429, 429]);
  const first = results.findIndex(({ status }) => status === 200);
  const firstMessage = (await results[first].json()).message;
  const { channelId, payload } = attempts[first];
  assert.equal((await post(writePath(channelId), sender.cookie, payload)).message.id, firstMessage.id);
  await json(`${channelsPath}/${channelId}/messages/${firstMessage.id}`, { method: "PATCH", cookie: sender.cookie,
    body: { body: "The same budget applies to edits", expectedVersion: 0 } }, 429);
  for (const [index, response] of results.entries()) {
    if (index !== first) await response.body?.cancel();
  }

  assert.equal((await switchMode(false)).workspace.communityMode, undefined);
  await send(sender, general, "https://example.test is allowed again");
  await request("/api/v1/agent/tools", { bearer: existingAgent.token });
  await post(webhookPath, owner.cookie, { name: "Webhooks are allowed again" }, 201);
  await request(existingWebhook.url, { method: "POST", body: { text: "Existing webhook can send again" } });
});
