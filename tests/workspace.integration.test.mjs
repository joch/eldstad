import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

const configuredUrl = process.env.ELDSTAD_WORKSPACE_TEST_URL;
const setupToken = process.env.ELDSTAD_WORKSPACE_TEST_SETUP_TOKEN;
const accountsPath = "/api/workspace/members";
const invitesPath = "/api/workspace/invites";
const channelsPath = "/api/chat/channels";
const agentTools = "/api/v1/agent/tools";

function workspaceClient(config) {
  const base = new URL(config);
  assert.ok(["http:", "https:"].includes(base.protocol), "use HTTP or HTTPS for the test workspace");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname), "the test requires an isolated loopback workspace");
  assert.ok(base.pathname === "/" && !base.hash && !base.search && !base.username && !base.password,
    "use a loopback origin without a path or credentials");

  function request(path, {
    method = "GET", body, cookie, bearer, timeout = 10_000,
  } = {}) {
    const url = new URL(path, base);
    assert.equal(url.origin, base.origin, "test requests must stay on the test instance");
    return fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: {
        Origin: base.origin,
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(cookie && { Cookie: cookie }),
        ...(bearer && { Authorization: `Bearer ${bearer}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function expectStatus(path, options, status = 200) {
    const response = await request(path, options);
    assert.equal(response.status, status, `${options?.method ?? "GET"} ${new URL(path, base).pathname}`);
    return response;
  }

  async function json(path, options, status) {
    return (await expectStatus(path, options, status)).json();
  }

  async function signIn({ email, password }) {
    const response = await expectStatus("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie, "Better Auth issued a session cookie");
    return cookie;
  }

  async function createInvite(email, cookie) {
    const { invite, url } = await json(invitesPath, { method: "POST", cookie, body: { email } }, 201);
    const link = new URL(url);
    assert.equal(link.origin, base.origin);
    assert.equal(link.pathname, "/join");
    assert.equal(link.search, "");
    const token = link.hash.slice(1);
    assert.ok(token.length >= 32, "the invitation includes a fragment token");
    assert.equal(invite.email, email);
    assert.ok(Date.parse(invite.expiresAt) > Date.parse(invite.createdAt), "the invitation has an expiry");
    return { invite, token };
  }

  return { createInvite, expectStatus, json, request, signIn };
}

async function verifyStreamClosed(response) {
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      assert.ok(!decoder.decode(value, { stream: true }).includes("data:"), "revoked session received a channel event");
    }
  } finally {
    await reader.cancel();
  }
}

test("an owner can set up a workspace, invite a teammate once, and revoke their access", {
  skip: !configuredUrl && !setupToken ? "Set the workspace test URL and setup token for a fresh loopback instance." : false,
  timeout: 35_000,
}, async () => {
  assert.ok(configuredUrl && setupToken, "both workspace test variables are required");
  const { createInvite, expectStatus, json, request, signIn } = workspaceClient(configuredUrl);
  const suffix = randomUUID();
  const owner = { name: "Workspace test owner", email: `owner-${suffix}@example.test`, password: randomBytes(24).toString("hex") };
  const member = { name: "Invited teammate", email: `teammate-${suffix}@example.test`, password: randomBytes(24).toString("hex") };
  const workspaceName = "Release team";
  const setup = { ...owner, workspaceName, token: setupToken };
  const createWorkspace = (body) => request("/api/workspace/setup", { method: "POST", body });
  const joinWorkspace = (body) => request("/api/workspace/join", { method: "POST", body });

  await expectStatus("/healthz");
  const beforeSetup = await json("/api/session");
  assert.equal(beforeSetup.demo, false, "workspace testing requires the non-demo configuration");
  assert.equal(beforeSetup.setupRequired, true, "workspace testing requires an empty disposable database");
  assert.equal(beforeSetup.user, null);
  await expectStatus(accountsPath, undefined, 401);

  assert.equal((await createWorkspace({ ...setup, token: randomBytes(32).toString("hex") })).status, 404);
  assert.equal((await json("/api/session")).setupRequired, true);
  const setups = await Promise.all([createWorkspace(setup), createWorkspace(setup)]);
  assert.deepEqual(setups.map(({ status }) => status).sort(), [201, 409], "only one owner can win simultaneous setup");
  assert.equal((await setups.find(({ status }) => status === 201).json()).created, true);
  assert.equal((await createWorkspace(setup)).status, 409);
  assert.equal((await json("/api/session")).setupRequired, false);
  const directSignUp = await request("/api/auth/sign-up/email", { method: "POST", body: member });
  assert.ok([403, 404].includes(directSignUp.status), "the public sign-up route cannot bypass the invitation");

  const ownerCookie = await signIn(owner);
  const ownerChat = await json("/api/chat", { cookie: ownerCookie });
  assert.equal(ownerChat.workspace.name, workspaceName);
  assert.equal(ownerChat.workspace.canManageMembers, true);
  assert.equal(ownerChat.channel.name, "releases");
  assert.equal(ownerChat.channel.canManageWebhooks, true);
  const foundOwner = (await json(accountsPath, { cookie: ownerCookie })).members.find(({ email }) => email === owner.email);
  assert.equal(foundOwner.role, "owner");
  assert.equal(foundOwner.revokedAt, null);
  assert.ok(Number.isFinite(Date.parse(foundOwner.joinedAt)));

  const createChannel = (name, visibility) => json(channelsPath, {
    method: "POST", cookie: ownerCookie, body: { name, visibility, description: "" },
  }, 201);
  const { channel: shared } = await createChannel("engineering", "workspace");
  const { channel: privateChannel } = await createChannel("private-planning", "private");
  const { message: announcement } = await json(`/api/chat/messages?channelId=${shared.id}`, {
    method: "POST", cookie: ownerCookie,
    body: { body: "A workspace announcement from before the invite.", threadId: null, idempotencyKey: randomUUID() },
  });

  const cancelledEmail = `cancelled-${suffix}@example.test`;
  const cancelled = await createInvite(cancelledEmail, ownerCookie);
  await expectStatus(`${invitesPath}/${cancelled.invite.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
  assert.equal((await joinWorkspace({ ...member, email: cancelledEmail, token: cancelled.token })).status, 404);

  const invitation = await createInvite(member.email, ownerCookie);
  const pending = await json(accountsPath, { cookie: ownerCookie });
  assert.deepEqual(pending.invites.find(({ id }) => id === invitation.invite.id), invitation.invite);
  assert.ok(!pending.invites.some(({ id }) => id === cancelled.invite.id));
  assert.ok(pending.invites.every((invite) => !("token" in invite) && !("secretDigest" in invite) && !("url" in invite)));

  const join = { ...member, token: invitation.token };
  assert.equal((await joinWorkspace({ ...join, email: `different-${suffix}@example.test` })).status, 404);
  const joins = await Promise.all([joinWorkspace(join), joinWorkspace(join)]);
  assert.deepEqual(joins.map(({ status }) => status).sort(), [201, 404], "an invitation can only be used once");
  assert.equal((await joins.find(({ status }) => status === 201).json()).created, true);
  assert.equal((await joinWorkspace(join)).status, 404);

  const memberCookie = await signIn(member);
  const memberChat = await json("/api/chat", { cookie: memberCookie });
  assert.equal(memberChat.channel.id, ownerChat.channel.id);
  assert.ok(!memberChat.workspace.canManageMembers);
  assert.equal(memberChat.channel.canManageWebhooks, false);
  const memberChannels = await json(channelsPath, { cookie: memberCookie });
  assert.equal(memberChannels.defaultChannelId, ownerChat.channel.id);
  assert.deepEqual(new Set(memberChannels.channels.map(({ id }) => id)), new Set([ownerChat.channel.id, shared.id]));
  const sharedHistory = await json(`/api/chat?channelId=${shared.id}`, { cookie: memberCookie });
  assert.deepEqual(sharedHistory.messages.find(({ id }) => id === announcement.id), announcement);
  await expectStatus(`/api/chat?channelId=${privateChannel.id}`, { cookie: memberCookie }, 404);
  const directory = await json(accountsPath, { cookie: ownerCookie });
  const foundMember = directory.members.find(({ email }) => email === member.email);
  assert.equal(foundMember.role, "member");
  assert.equal(foundMember.revokedAt, null);
  assert.ok(!directory.invites.some(({ id }) => id === invitation.invite.id));
  await expectStatus(accountsPath, { cookie: memberCookie }, 403);
  await expectStatus(invitesPath, { method: "POST", cookie: memberCookie, body: { email: cancelledEmail } }, 403);
  await expectStatus(`${invitesPath}/${cancelled.invite.id}`, { method: "DELETE", cookie: memberCookie }, 403);
  await expectStatus(`${accountsPath}/${foundOwner.id}`, { method: "DELETE", cookie: memberCookie }, 403);
  const ownerRemoval = await request(`${accountsPath}/${foundOwner.id}`, { method: "DELETE", cookie: ownerCookie });
  assert.ok([400, 403, 409].includes(ownerRemoval.status), "the workspace keeps its owner");

  const webhook = await json("/api/chat/webhooks", { method: "POST", cookie: ownerCookie, body: { name: "Workspace test deploys" } }, 201);
  await expectStatus(webhook.url, { method: "POST", body: { text: "The test workspace is live." } });
  const root = (await json("/api/chat", { cookie: memberCookie })).messages.find(({ author }) => author.id === webhook.webhook.id);
  assert.ok(root, "new members can see deploys in their channel");
  const { message: reply } = await json("/api/chat/messages", {
    method: "POST",
    cookie: memberCookie,
    body: { body: "I can see the deploy.", threadId: root.id, idempotencyKey: randomUUID() },
  });
  assert.equal(reply.author.id, foundMember.id);
  const agent = await json(`/api/chat/channels/${memberChat.channel.id}/agents`, {
    method: "POST", cookie: memberCookie, body: { name: "Teammate’s agent" },
  }, 201);
  await expectStatus(agentTools, { bearer: agent.token });
  const latest = await json("/api/chat", { cookie: memberCookie });
  const stream = await expectStatus(`/api/chat/events?after=${latest.cursor}`, { cookie: memberCookie });

  try {
    await expectStatus(`${accountsPath}/${foundMember.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
    await verifyStreamClosed(stream);
  } finally {
    if (!stream.body.locked) await stream.body.cancel();
  }
  assert.equal((await json("/api/session", { cookie: memberCookie })).user, null);
  await expectStatus("/api/chat", { cookie: memberCookie }, 401);
  await expectStatus("/api/chat/events?after=0", { cookie: memberCookie }, 401);
  await expectStatus(agentTools, { bearer: agent.token }, 401);
  const deniedSignIn = await request("/api/auth/sign-in/email", {
    method: "POST", body: { email: member.email, password: member.password },
  });
  assert.ok([400, 401, 403].includes(deniedSignIn.status), "a revoked member cannot start a new session");

  const retained = await json("/api/chat", { cookie: ownerCookie });
  assert.equal(retained.messages.find(({ id }) => id === reply.id).author.name, member.name);
  const revoked = (await json(accountsPath, { cookie: ownerCookie })).members.find(({ id }) => id === foundMember.id);
  assert.ok(Number.isFinite(Date.parse(revoked.revokedAt)), "the owner can see that the member was revoked");
});
