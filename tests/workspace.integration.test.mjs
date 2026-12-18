import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const configuredUrl = process.env.ELDSTAD_WORKSPACE_TEST_URL;
const setupToken = process.env.ELDSTAD_WORKSPACE_TEST_SETUP_TOKEN;
const accountsPath = "/api/workspace/members";
const invitesPath = "/api/workspace/invites";
const settingsPath = "/api/workspace/settings";
const logoPath = "/api/workspace/logo";
const emojiPath = "/api/workspace/emoji";
const rolesPath = "/api/workspace/roles";
const channelsPath = "/api/chat/channels";
const channelGroupsPath = "/api/chat/channel-groups";
const agentTools = "/api/v1/agent/tools";

function workspaceClient(config) {
  const base = new URL(config);
  assert.ok(["http:", "https:"].includes(base.protocol), "use HTTP or HTTPS for the test workspace");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname), "the test requires an isolated loopback workspace");
  assert.ok(base.pathname === "/" && !base.hash && !base.search && !base.username && !base.password,
    "use a loopback origin without a path or credentials");

  function request(path, {
    method = "GET", body, cookie, bearer, type = "application/json", timeout = 10_000,
  } = {}) {
    const url = new URL(path, base);
    assert.equal(url.origin, base.origin, "test requests must stay on the test instance");
    return fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: {
        Origin: base.origin,
        ...(body !== undefined && { "Content-Type": type }),
        ...(cookie && { Cookie: cookie }),
        ...(bearer && { Authorization: `Bearer ${bearer}` }),
      },
      body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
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

test("workspace setup, administration, and access revocation", {
  skip: !configuredUrl && !setupToken ? "Set the workspace test URL and setup token for a fresh loopback instance." : false,
  timeout: 35_000,
}, async (t) => {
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
  await expectStatus(settingsPath, undefined, 401);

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
  assert.equal(ownerChat.channel.name, "general");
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
  const { clientSendId: announcementSendId, ...publicAnnouncement } = announcement;
  assert.ok(announcementSendId);
  assert.deepEqual(sharedHistory.messages.find(({ id }) => id === announcement.id), publicAnnouncement);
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

  const originalChannelId = ownerChat.channel.id;
  const updateSettings = (cookie, name, defaultChannelId, channelCreationPolicy) => ({
    method: "PATCH", cookie, body: { name, defaultChannelId, channelCreationPolicy },
  });
  const updateRole = (cookie, id, role, status = 200) =>
    expectStatus(`${accountsPath}/${id}/role`, { method: "PATCH", cookie, body: { role } }, status);
  const revokeMember = (cookie, id, status = 204) =>
    expectStatus(`${accountsPath}/${id}`, { method: "DELETE", cookie }, status);

  await t.test("the owner can rename the workspace and choose a workspace-visible default", async () => {
    const { channel: dm } = await json("/api/chat/direct-messages", {
      method: "POST", cookie: ownerCookie, body: { userId: foundMember.id },
    });
    const initial = await json(settingsPath, { cookie: ownerCookie });
    assert.deepEqual(initial.workspace, {
      id: ownerChat.workspace.id, name: workspaceName, role: "owner", canManageMembers: true, canManageSettings: true,
    });
    assert.equal(initial.defaultChannelId, originalChannelId);
    assert.equal(initial.channelCreationPolicy, "everyone");
    assert.deepEqual(new Set(initial.channels.map(({ id, name }) => `${id}:${name}`)),
      new Set([`${originalChannelId}:general`, `${shared.id}:engineering`]));
    await expectStatus(settingsPath, { cookie: memberCookie }, 403);
    await expectStatus(settingsPath, updateSettings(memberCookie, "Denied rename", shared.id), 403);
    await expectStatus(settingsPath, updateSettings(ownerCookie, "   ", shared.id), 400);
    for (const ineligibleId of [privateChannel.id, dm.id, randomUUID()]) {
      await expectStatus(settingsPath, updateSettings(ownerCookie, "Denied rename", ineligibleId), 400);
    }
    assert.deepEqual(await json(settingsPath, { cookie: ownerCookie }), initial);

    try {
      const name = "Workspace settings test";
      const edited = await json(settingsPath, updateSettings(ownerCookie, `  ${name}  `, shared.id));
      assert.deepEqual(edited.workspace, { ...initial.workspace, name });
      assert.equal(edited.defaultChannelId, shared.id);
      assert.equal(edited.channelCreationPolicy, "everyone", "older clients can omit the channel policy");
      const directory = await json(channelsPath, { cookie: memberCookie });
      assert.equal(directory.defaultChannelId, shared.id);
      assert.deepEqual(directory.workspace, {
        id: ownerChat.workspace.id, name, role: "member", canManageMembers: false, canManageSettings: false,
      });
      assert.equal((await json("/api/chat", { cookie: memberCookie })).channel.id, shared.id);
      assert.equal((await json(`/api/chat?channelId=${originalChannelId}`, { cookie: memberCookie })).channel.id, originalChannelId);
    } finally {
      await expectStatus(settingsPath, updateSettings(ownerCookie, workspaceName, originalChannelId));
    }
  });

  await t.test("workspace owners can upload, replace, and remove the logo for members", async () => {
    const [firstImage, secondImage] = await Promise.all([
      readFile(new URL("../apps/web/public/icons/icon-192.png", import.meta.url)),
      readFile(new URL("../apps/web/public/icons/icon-512.png", import.meta.url)),
    ]);
    const upload = (cookie, body) => ({ method: "PUT", cookie, body, type: "application/octet-stream" });
    const remove = (cookie) => ({ method: "DELETE", cookie });
    const currentLogo = async (cookie) => (await json(channelsPath, { cookie })).workspace.logoId;
    assert.equal(await currentLogo(memberCookie), undefined);
    await expectStatus(logoPath, upload(undefined, firstImage), 401);
    await expectStatus(logoPath, upload(memberCookie, firstImage), 403);
    await expectStatus(logoPath, upload(ownerCookie, Buffer.from("<svg/>")), 415);
    await expectStatus(logoPath, upload(ownerCookie, Buffer.alloc(256 * 1024 + 1)), 413);

    const { logoId: first } = await json(logoPath, upload(ownerCookie, firstImage));
    assert.match(first, /^[a-f0-9-]{36}$/);
    assert.equal(await currentLogo(memberCookie), first);
    assert.equal((await json(settingsPath, { cookie: ownerCookie })).workspace.logoId, first);
    assert.equal((await json("/api/chat", { cookie: memberCookie })).workspace.logoId, first);
    const asset = `${logoPath}/${first}`;
    await expectStatus(asset, undefined, 401);
    const response = await expectStatus(asset, { cookie: memberCookie });
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("cache-control") ?? "", /private.*no-store/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), firstImage);

    await expectStatus(logoPath, remove(memberCookie), 403);
    const { logoId: second } = await json(logoPath, upload(ownerCookie, secondImage));
    assert.match(second, /^[a-f0-9-]{36}$/);
    assert.notEqual(second, first);
    await expectStatus(asset, { cookie: memberCookie }, 404);
    assert.equal(await currentLogo(memberCookie), second);

    assert.deepEqual(await json(logoPath, remove(ownerCookie)), { logoId: null });
    assert.equal(await currentLogo(memberCookie), undefined);
    await expectStatus(`${logoPath}/${second}`, { cookie: memberCookie }, 404);
  });

  await t.test("custom emoji can be used by members and retirement preserves reactions", async () => {
    const image = await readFile(new URL("../apps/web/public/icons/icon-192.png", import.meta.url));
    const named = (name) => `${emojiPath}?name=${encodeURIComponent(name)}`;
    const upload = (cookie, body = image) => ({ method: "POST", cookie, body, type: "application/octet-stream" });
    const retire = (cookie) => ({ method: "DELETE", cookie });
    const name = "ship-it";
    const messagePath = `${channelsPath}/${shared.id}/messages/${announcement.id}`;
    const reactionsPath = `${messagePath}/reactions`;
    const snapshotPath = `/api/chat?channelId=${shared.id}`;
    const list = (cookie) => json(emojiPath, { cookie });
    const react = (cookie, body) => ({ method: "POST", cookie, body });
    const messageReactions = (messages) => messages.find(({ id }) => id === announcement.id)?.reactions;
    const assertReactions = (actual, expected) => {
      const byEmoji = (reactions) => [...reactions].sort((left, right) => left.emoji.localeCompare(right.emoji));
      assert.deepEqual(byEmoji(actual), byEmoji(expected));
    };

    await expectStatus(emojiPath, undefined, 401);
    assert.deepEqual(await list(memberCookie), { emoji: [] });
    await expectStatus(named(name), upload(undefined), 401);
    await expectStatus(named(name), upload(memberCookie), 403);
    await expectStatus(named("has spaces"), upload(ownerCookie), 400);
    await expectStatus(named(name), upload(ownerCookie, Buffer.from("<svg/>")), 415);
    await expectStatus(named(name), upload(ownerCookie, Buffer.alloc(256 * 1024 + 1)), 413);
    const { emoji } = await json(named("  Ship-It  "), upload(ownerCookie), 201);
    assert.match(emoji.id, /^[a-f0-9-]{36}$/);
    assert.equal(emoji.name, name);
    await expectStatus(named(name), upload(ownerCookie), 409);
    assert.deepEqual(await list(memberCookie), { emoji: [emoji] });

    const asset = `${emojiPath}/${emoji.id}`;
    await expectStatus(asset, undefined, 401);
    await expectStatus(`${emojiPath}/${randomUUID()}`, { cookie: memberCookie }, 404);
    const response = await expectStatus(asset, { cookie: memberCookie });
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
    await expectStatus(asset, retire(memberCookie), 403);

    const selected = { customEmojiId: emoji.id, reacted: true };
    await expectStatus(reactionsPath, react(memberCookie, { ...selected, emoji: "🚀" }), 400);
    await expectStatus(reactionsPath, react(memberCookie, { customEmojiId: randomUUID(), reacted: true }), 404);
    const before = await json(snapshotPath, { cookie: memberCookie });
    await json(reactionsPath, react(ownerCookie, { emoji: "🚀", reacted: true }));
    const key = `custom:${emoji.id}`;
    const own = { emoji: key, count: 1, reacted: true, customEmoji: emoji };
    const expected = [own, { emoji: "🚀", count: 1, reacted: false }];
    for (const result of await Promise.all([json(reactionsPath, react(memberCookie, selected)),
      json(reactionsPath, react(memberCookie, selected))])) {
      assertReactions(result.reactions, expected);
    }
    assertReactions(messageReactions((await json(snapshotPath, { cookie: memberCookie })).messages), expected);
    const published = await json(`/api/chat/changes?channelId=${shared.id}&after=${before.cursor}`, { cookie: memberCookie });
    assertReactions(messageReactions(published.messages), expected);
    const { page } = await json(`/api/chat/history?channelId=${shared.id}`, { cookie: memberCookie });
    assertReactions(messageReactions(page.messages), expected);
    const thread = await json(`/api/chat/thread?channelId=${shared.id}&threadId=${announcement.id}`, { cookie: memberCookie });
    assertReactions(thread.root.reactions, expected);
    const edited = await json(messagePath, {
      method: "PATCH", cookie: ownerCookie, body: { body: "Updated announcement", expectedVersion: 0 },
    });
    assertReactions(edited.message.reactions, [{ ...own, reacted: false }, { emoji: "🚀", count: 1, reacted: true }]);

    await updateRole(ownerCookie, foundMember.id, "admin");
    try {
      await expectStatus(asset, retire(memberCookie), 204);
      await expectStatus(asset, retire(memberCookie), 204);
      assert.deepEqual(await list(ownerCookie), { emoji: [] });
      await expectStatus(asset, { cookie: memberCookie });
      await expectStatus(reactionsPath, react(ownerCookie, selected), 409);
      const roster = await json(reactionsPath, { cookie: ownerCookie });
      const retired = { ...emoji, retired: true };
      assert.deepEqual(roster.reactions.find((entry) => entry.emoji === key), {
        emoji: key, customEmoji: retired, people: [{ id: foundMember.id, name: foundMember.name }],
      });
      const after = await json(snapshotPath, { cookie: memberCookie });
      assertReactions(messageReactions(after.messages), [{ ...own, customEmoji: retired }, expected[1]]);

      const { emoji: replacement } = await json(named(name), upload(memberCookie), 201);
      assert.notEqual(replacement.id, emoji.id, "reusing a shortcode does not bring back the retired emoji");
      assert.deepEqual(await list(ownerCookie), { emoji: [replacement] });
      assert.deepEqual((await json(reactionsPath, react(memberCookie, { ...selected, reacted: false }))).reactions, [expected[1]]);
      await expectStatus(`${emojiPath}/${replacement.id}`, retire(memberCookie), 204);
    } finally {
      await updateRole(ownerCookie, foundMember.id, "member");
    }
  });

  await t.test("admins manage regular members while owners control roles and settings", async () => {
    await updateRole(memberCookie, foundMember.id, "admin", 403);
    await updateRole(memberCookie, foundMember.id, "owner", 403);
    await updateRole(ownerCookie, foundOwner.id, "member", 409);
    const promoted = await (await updateRole(ownerCookie, foundMember.id, "admin")).json();
    assert.deepEqual(promoted.member, { ...foundMember, role: "admin" });
    const adminDirectory = await json(channelsPath, { cookie: memberCookie });
    assert.deepEqual(adminDirectory.workspace, {
      id: ownerChat.workspace.id, name: workspaceName, role: "admin", canManageMembers: true, canManageSettings: false,
    });
    assert.equal(adminDirectory.canCreateChannel, true);
    assert.ok(!adminDirectory.channels.some(({ id }) => id === privateChannel.id));
    assert.equal((await json(accountsPath, { cookie: memberCookie })).members.find(({ id }) => id === foundMember.id).role, "admin");
    await expectStatus(settingsPath, { cookie: memberCookie }, 403);
    await expectStatus(settingsPath, updateSettings(memberCookie, "Denied rename", shared.id), 403);
    await expectStatus(logoPath, { method: "DELETE", cookie: memberCookie }, 403);
    await expectStatus(`/api/chat?channelId=${privateChannel.id}`, { cookie: memberCookie }, 404);
    await expectStatus("/api/chat/webhooks", { cookie: memberCookie }, 403);
    await expectStatus(`${channelsPath}/${shared.id}/share`, { cookie: memberCookie }, 403);
    await updateRole(memberCookie, foundMember.id, "member", 403);
    await revokeMember(memberCookie, foundOwner.id, 403);

    const adminCancelled = await createInvite(`admin-cancelled-${suffix}@example.test`, memberCookie);
    await expectStatus(`${invitesPath}/${adminCancelled.invite.id}`, { method: "DELETE", cookie: memberCookie }, 204);
    const newcomer = { ...member, name: "Admin-invited teammate", email: `newcomer-${suffix}@example.test` };
    const adminInvite = await createInvite(newcomer.email, memberCookie);
    assert.equal((await joinWorkspace({ ...newcomer, token: adminInvite.token })).status, 201);
    const admitted = (await json(accountsPath, { cookie: memberCookie })).members.find(({ email }) => email === newcomer.email);
    assert.equal(admitted.role, "member", "an invitation from an admin confers member privileges");
    const { channel: otherDm } = await json("/api/chat/direct-messages", {
      method: "POST", cookie: ownerCookie, body: { userId: admitted.id },
    });
    await expectStatus(`/api/chat?channelId=${otherDm.id}`, { cookie: memberCookie }, 404);
    await updateRole(memberCookie, admitted.id, "admin", 403);
    await updateRole(ownerCookie, admitted.id, "admin");
    await revokeMember(memberCookie, admitted.id, 403);
    await updateRole(ownerCookie, admitted.id, "member");
    await revokeMember(memberCookie, admitted.id);
    const removed = (await json(accountsPath, { cookie: memberCookie })).members.find(({ id }) => id === admitted.id);
    assert.ok(Number.isFinite(Date.parse(removed.revokedAt)));
    await updateRole(ownerCookie, admitted.id, "admin", 404);

    const demoted = await (await updateRole(ownerCookie, foundMember.id, "member")).json();
    assert.deepEqual(demoted.member, foundMember);
    assert.equal((await json(channelsPath, { cookie: memberCookie })).workspace.role, "member");
    await expectStatus(accountsPath, { cookie: memberCookie }, 403);
    await expectStatus(invitesPath, {
      method: "POST", cookie: memberCookie, body: { email: `denied-after-demotion-${suffix}@example.test` },
    }, 403);
    await expectStatus(`/api/chat?channelId=${shared.id}`, { cookie: memberCookie });
  });

  await t.test("owners can share responsibility and concurrent demotions keep an active owner", async () => {
    const promoted = await (await updateRole(ownerCookie, foundMember.id, "owner")).json();
    assert.deepEqual(promoted.member, { ...foundMember, role: "owner" });
    const coOwnerSettings = await json(settingsPath, { cookie: memberCookie });
    assert.equal(coOwnerSettings.workspace.role, "owner");
    await expectStatus(`/api/chat?channelId=${privateChannel.id}`, { cookie: memberCookie }, 404);
    await revokeMember(memberCookie, foundOwner.id, 409);

    const ownerTask = (cookie, memberId) => request(`${accountsPath}/${memberId}/role`, {
      method: "PATCH", cookie, body: { role: "admin" },
    });
    const [first, second] = await Promise.all([
      ownerTask(ownerCookie, foundOwner.id), ownerTask(memberCookie, foundMember.id),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409]);
    const remainingCookie = first.status === 200 ? memberCookie : ownerCookie;
    const activeOwners = (await json(accountsPath, { cookie: remainingCookie })).members
      .filter(({ role, revokedAt }) => role === "owner" && !revokedAt);
    assert.equal(activeOwners.length, 1);
    await updateRole(remainingCookie, activeOwners[0].id, "member", 409);
    await updateRole(remainingCookie, foundOwner.id, "owner");
    await updateRole(ownerCookie, foundMember.id, "member");
  });

  await t.test("channel creation follows the workspace policy and member-owned channels can be handed over", async () => {
    const setPolicy = (policy, cookie = ownerCookie, status = 200) =>
      json(settingsPath, updateSettings(cookie, workspaceName, originalChannelId, policy), status);
    const createAsMember = (name, visibility) => ({ method: "POST", cookie: memberCookie, body: { name, visibility } });
    const canCreate = async (cookie = memberCookie) => (await json(channelsPath, { cookie })).canCreateChannel;
    const snapshot = (channelId, cookie, status = 200) => json(`/api/chat?channelId=${channelId}`, { cookie }, status);

    assert.equal(await canCreate(), true);
    await setPolicy("owners", memberCookie, 403);
    await setPolicy("invalid", ownerCookie, 400);
    assert.equal((await setPolicy("owners")).channelCreationPolicy, "owners");
    assert.equal((await json(settingsPath, updateSettings(ownerCookie, workspaceName, originalChannelId))).channelCreationPolicy, "owners");
    assert.equal(await canCreate(), false);
    assert.equal(await canCreate(ownerCookie), true);
    await expectStatus(channelsPath, createAsMember("denied-creation", "workspace"), 403);
    await updateRole(ownerCookie, foundMember.id, "admin");
    assert.equal(await canCreate(), false);
    await setPolicy("admins");
    assert.equal(await canCreate(), true);
    const { channel: publicRoom } = await json(channelsPath, createAsMember("admin-created", "workspace"), 201);
    assert.equal(publicRoom.canManageSettings, true);
    assert.equal(publicRoom.canShare, false);
    await updateRole(ownerCookie, foundMember.id, "member");
    assert.equal(await canCreate(), false);
    await expectStatus(channelsPath, createAsMember("denied-private", "private"), 403);

    await setPolicy("everyone");
    const { channel: privateRoom } = await json(channelsPath, createAsMember("member-created", "private"), 201);
    const ownership = (id) => `${channelsPath}/${id}/ownership`;
    const transfer = (channelId, cookie, memberId, status = 200) =>
      json(ownership(channelId), { method: "PUT", cookie, body: { memberId } }, status);
    const send = (channelId) => json(`/api/chat/messages?channelId=${channelId}`, { cookie: memberCookie, method: "POST",
      body: { body: "History before the handover", threadId: null, idempotencyKey: randomUUID() } });

    assert.equal(privateRoom.canManageMembers, true);
    assert.equal(privateRoom.canShare, false);
    await snapshot(privateRoom.id, ownerCookie, 404);
    await expectStatus(ownership(privateRoom.id), { cookie: ownerCookie }, 404);
    await expectStatus(`${channelsPath}/${privateRoom.id}/share`, { cookie: memberCookie, method: "POST", body: {} }, 403);
    await expectStatus(`${channelsPath}/${privateRoom.id}/share`, { cookie: ownerCookie }, 404);
    assert.deepEqual(await json(ownership(privateRoom.id), { cookie: memberCookie }), { members: [] });
    await transfer(privateRoom.id, memberCookie, foundOwner.id, 404);
    const { message } = await send(privateRoom.id);

    await expectStatus(`${channelsPath}/${privateRoom.id}/members/${foundOwner.id}`, { cookie: memberCookie, method: "PUT" }, 204);
    const before = (await snapshot(privateRoom.id, ownerCookie)).channel;
    assert.equal(before.canShare, true, "a workspace owner already in the channel can approve sharing");
    assert.equal(before.canManageSettings, false);
    await expectStatus(`${channelsPath}/${privateRoom.id}/share`, { cookie: ownerCookie });
    await expectStatus(`${channelsPath}/${privateRoom.id}/share`, { cookie: ownerCookie, method: "POST" }, 201);
    await expectStatus(`${channelsPath}/${privateRoom.id}/share`, { cookie: ownerCookie, method: "DELETE" }, 204);
    await expectStatus(ownership(privateRoom.id), { cookie: ownerCookie }, 403);
    const { members: choices } = await json(ownership(privateRoom.id), { cookie: memberCookie });
    assert.deepEqual(choices.map(({ id }) => id), [foundOwner.id]);

    const handedOver = await transfer(privateRoom.id, memberCookie, foundOwner.id);
    assert.equal(handedOver.channel.canManageSettings, false);
    const after = await snapshot(privateRoom.id, ownerCookie);
    assert.equal(after.channel.canManageSettings, true);
    assert.equal(after.channel.canManageMembers, true);
    const { clientSendId, ...publicMessage } = message;
    assert.ok(clientSendId);
    assert.deepEqual(after.messages.find(({ id }) => id === message.id), publicMessage);
    assert.deepEqual((await snapshot(privateRoom.id, memberCookie)).messages.find(({ id }) => id === message.id), message);
    await transfer(privateRoom.id, memberCookie, foundOwner.id, 403);

    assert.equal((await snapshot(publicRoom.id, ownerCookie)).channel.canShare, true);
    await expectStatus(`${channelsPath}/${publicRoom.id}/archive`, { method: "PATCH", cookie: memberCookie, body: { archived: true } });
    await transfer(publicRoom.id, memberCookie, foundOwner.id);
    const archivedSuccessor = (await snapshot(publicRoom.id, ownerCookie)).channel;
    assert.equal(archivedSuccessor.canManageSettings, true);
    assert.ok(archivedSuccessor.archivedAt);
    await expectStatus(`${channelsPath}/${publicRoom.id}/archive`, { method: "PATCH", cookie: ownerCookie, body: { archived: false } });
  });

  await t.test("workspace channel groups share assignments while respecting channel access and group ownership", async () => {
    const groupPath = (id) => `${channelGroupsPath}/${id}`;
    const groupList = async (cookie) => {
      const { channelGroups } = await json(channelsPath, { cookie });
      return channelGroups.map((group) => ({ ...group, channels: group.channels.toSorted() }))
        .sort((left, right) => left.id.localeCompare(right.id));
    };
    const createGroup = (cookie, name, status = 201) =>
      json(channelGroupsPath, { method: "POST", cookie, body: { name } }, status);
    const renameGroup = (id, cookie, name, status = 200) =>
      json(groupPath(id), { method: "PATCH", cookie, body: { name } }, status);
    const assign = (id, cookie, channelKey, assigned = true, status = 204) =>
      expectStatus(`${groupPath(id)}/channels`, { method: "PUT", cookie, body: { channelKey, assigned } }, status);
    const setArchived = (archived) => expectStatus(`${channelsPath}/${shared.id}/archive`, {
      method: "PATCH", cookie: ownerCookie, body: { archived },
    });
    const channelKey = ({ id }) => `channel:${id}`;
    const defaultKey = `channel:${originalChannelId}`;
    const sharedKey = channelKey(shared);
    const privateKey = channelKey(privateChannel);

    assert.deepEqual(await groupList(ownerCookie), []);
    await createGroup(undefined, "Unauthenticated", 401);
    await createGroup(ownerCookie, "   ", 400);
    const { group: ownerGroup } = await createGroup(ownerCookie, "  Delivery  ");
    assert.deepEqual(ownerGroup, { id: ownerGroup.id, name: "Delivery", canManage: true, channels: [] });
    await createGroup(memberCookie, "delivery", 409);
    const { group: memberGroup } = await createGroup(memberCookie, "Planning");
    await renameGroup(memberGroup.id, memberCookie, "DELIVERY", 409);
    const createGroupedChannel = (groupId) => ({
      method: "POST", cookie: memberCookie, body: { name: "member-group-private", visibility: "private", groupId },
    });
    await expectStatus(channelsPath, createGroupedChannel("not-a-uuid"), 400);
    await expectStatus(channelsPath, createGroupedChannel(randomUUID()), 404);
    await expectStatus(channelsPath, createGroupedChannel(ownerGroup.id), 403);
    const { channel: memberPrivate } = await json(channelsPath, createGroupedChannel(memberGroup.id.toUpperCase()), 201);
    const memberPrivateKey = channelKey(memberPrivate);
    assert.deepEqual((await groupList(memberCookie)).find(({ id }) => id === memberGroup.id).channels, [memberPrivateKey]);
    assert.deepEqual((await groupList(ownerCookie)).find(({ id }) => id === memberGroup.id).channels, []);
    const { channel: dm } = await json("/api/chat/direct-messages", {
      method: "POST", cookie: ownerCookie, body: { userId: foundMember.id },
    });

    await expectStatus(settingsPath, updateSettings(ownerCookie, workspaceName, originalChannelId, "owners"));
    try {
      assert.equal((await json(channelsPath, { cookie: memberCookie })).canCreateChannel, false);
      await createGroup(memberCookie, "Denied by policy", 403);
      assert.equal((await renameGroup(memberGroup.id, memberCookie, "Project planning")).group.name, "Project planning");
    } finally {
      await expectStatus(settingsPath, updateSettings(ownerCookie, workspaceName, originalChannelId, "everyone"));
    }

    await renameGroup(ownerGroup.id, memberCookie, "Denied rename", 403);
    await expectStatus(groupPath(ownerGroup.id), { method: "DELETE", cookie: memberCookie }, 403);
    await assign(ownerGroup.id, memberCookie, sharedKey, true, 403);
    await assign(memberGroup.id, memberCookie, privateKey, true, 404);
    await assign(memberGroup.id, ownerCookie, memberPrivateKey, true, 404);
    await assign(ownerGroup.id, ownerCookie, channelKey(dm), true, 404);
    await assign(ownerGroup.id, ownerCookie, `shared:${shared.id}`, true, 404);
    await assign(ownerGroup.id, ownerCookie, `dm:${dm.id}`, true, 400);

    await Promise.all([
      assign(ownerGroup.id, ownerCookie, defaultKey),
      assign(ownerGroup.id, ownerCookie, sharedKey),
      assign(ownerGroup.id, ownerCookie, privateKey),
    ]);
    const ownerView = await groupList(ownerCookie);
    assert.deepEqual(new Set(ownerView.find(({ id }) => id === ownerGroup.id).channels), new Set([defaultKey, sharedKey, privateKey]));
    assert.deepEqual((await json(channelsPath, { cookie: ownerCookie })).channelGroups.find(({ id }) => id === ownerGroup.id).channels,
      [sharedKey, defaultKey, privateKey], "channels appear in alphabetical order within the group");
    assert.deepEqual(ownerView.find(({ id }) => id === memberGroup.id),
      { id: memberGroup.id, name: "Project planning", canManage: true, channels: [] });
    const memberView = await groupList(memberCookie);
    assert.deepEqual(memberView.find(({ id }) => id === ownerGroup.id),
      { ...ownerGroup, canManage: false, channels: [sharedKey, defaultKey].sort() });
    assert.deepEqual(memberView.find(({ id }) => id === memberGroup.id),
      { id: memberGroup.id, name: "Project planning", canManage: true, channels: [memberPrivateKey] });

    await assign(memberGroup.id, memberCookie, sharedKey, true, 403);
    await assign(memberGroup.id, memberCookie, sharedKey, false);
    assert.deepEqual(await groupList(memberCookie), memberView, "unassign only affects the named group");
    const renamed = (await renameGroup(memberGroup.id, ownerCookie, "Roadmap")).group;
    assert.deepEqual(renamed, { id: memberGroup.id, name: "Roadmap", canManage: true, channels: [] },
      "rename responses also respect private channel visibility");
    await assign(memberGroup.id, ownerCookie, sharedKey);
    await assign(memberGroup.id, memberCookie, sharedKey);
    const afterMove = await groupList(memberCookie);
    assert.deepEqual(afterMove.find(({ id }) => id === ownerGroup.id).channels, [defaultKey]);
    assert.deepEqual(afterMove.find(({ id }) => id === memberGroup.id),
      { ...renamed, channels: [memberPrivateKey, sharedKey].sort() });
    assert.deepEqual(new Set((await groupList(ownerCookie)).find(({ id }) => id === ownerGroup.id).channels),
      new Set([defaultKey, privateKey]), "the move preserves other assignments in the source group");

    await setArchived(true);
    try {
      assert.deepEqual((await groupList(memberCookie)).find(({ id }) => id === memberGroup.id).channels, [memberPrivateKey]);
      await assign(memberGroup.id, ownerCookie, sharedKey, true, 404);
    } finally {
      await setArchived(false);
    }
    assert.deepEqual(await groupList(memberCookie), afterMove, "restoring a channel restores its group assignment");

    await assign(memberGroup.id, memberCookie, sharedKey, false);
    assert.deepEqual((await groupList(memberCookie)).find(({ id }) => id === memberGroup.id).channels, [memberPrivateKey]);
    await expectStatus(groupPath(memberGroup.id), { method: "DELETE", cookie: memberCookie }, 204);
    assert.deepEqual(await groupList(memberCookie), afterMove.filter(({ id }) => id !== memberGroup.id));
    const afterDelete = await json(channelsPath, { cookie: memberCookie });
    assert.ok(afterDelete.channels.some(({ id }) => id === shared.id), "deleting a group leaves its channels accessible");
    assert.ok(afterDelete.channels.some(({ id }) => id === memberPrivate.id));
    await expectStatus(groupPath(ownerGroup.id), { method: "DELETE", cookie: ownerCookie }, 204);
  });

  await t.test("an inactive local channel shows unread messages until that member marks the channel read", async () => {
    const { channel: background } = await createChannel("unread-background", "workspace");
    const unread = async (cookie) =>
      (await json(channelsPath, { cookie })).channels.find(({ id }) => id === background.id).unread;
    const send = async (body, threadId = null) => (await json(`/api/chat/messages?channelId=${background.id}`, {
      method: "POST", cookie: ownerCookie, body: { body, threadId, idempotencyKey: randomUUID() },
    })).message;
    const markRead = (message) => json(`/api/chat/read?channelId=${background.id}`, {
      method: "POST", cookie: memberCookie, body: { threadId: null, through: message.sequence },
    });

    assert.equal((await json("/api/chat", { cookie: memberCookie })).channel.id, originalChannelId);
    assert.equal(await unread(memberCookie), false);
    const root = await send("A new message in a background channel.");
    assert.equal(await unread(memberCookie), true);
    assert.equal(await unread(ownerCookie), false, "a member's own post does not make the channel unread");
    assert.equal((await json(`/api/chat?channelId=${background.id}`, { cookie: memberCookie })).readPositions[background.id], undefined);
    assert.equal(await unread(memberCookie), true, "loading a channel snapshot does not mark it read");
    assert.equal((await markRead(root)).through, root.sequence);
    assert.equal(await unread(memberCookie), false);

    await send("A reply inside the thread.", root.id);
    assert.equal(await unread(memberCookie), false, "thread replies do not set the top-level unread marker");
    const nextRoot = await send("The channel receives another top-level message.");
    assert.equal(await unread(memberCookie), true);
    await markRead(nextRoot);
    assert.equal(await unread(memberCookie), false);
  });

  let retainedRoleId;
  await t.test("custom roles are managed by owners and admins without granting workspace access", async () => {
    const roleInput = { name: " Engineering ", handle: " @Engineering " };
    const create = (cookie, body = roleInput) => ({ method: "POST", cookie, body });
    const assign = (roleId, memberId, cookie, method = "PUT") =>
      json(`${rolesPath}/${roleId}/members/${memberId}`, { method, cookie });

    await expectStatus(rolesPath, undefined, 401);
    await expectStatus(rolesPath, { cookie: memberCookie }, 403);
    await expectStatus(rolesPath, create(memberCookie), 403);
    for (const handle of ["@admin", "@here", "engineering team", "9engineers", "engineering--team", "a".repeat(33)]) {
      await expectStatus(rolesPath, create(ownerCookie, { name: "Engineering", handle }), 400);
    }
    const attempts = await Promise.all([request(rolesPath, create(ownerCookie)), request(rolesPath, create(ownerCookie))]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
    const { role } = await attempts.find(({ status }) => status === 201).json();
    assert.deepEqual(role, { id: role.id, name: "Engineering", handle: "engineering", memberIds: [] });

    const rolePath = `${rolesPath}/${role.id}`;
    const memberPath = `${rolePath}/members/${foundMember.id}`;
    await expectStatus(memberPath, { method: "PUT", cookie: memberCookie }, 403);
    await expectStatus(rolePath, { method: "DELETE", cookie: memberCookie }, 403);
    await expectStatus(`${rolePath}/members/${randomUUID()}`, { method: "PUT", cookie: ownerCookie }, 404);
    assert.deepEqual((await assign(role.id, foundMember.id, ownerCookie)).role.memberIds, [foundMember.id]);
    assert.deepEqual((await assign(role.id, foundMember.id, ownerCookie)).role.memberIds, [foundMember.id]);
    await expectStatus(settingsPath, { cookie: memberCookie }, 403);
    await expectStatus(`/api/chat?channelId=${privateChannel.id}`, { cookie: memberCookie }, 404);

    await updateRole(ownerCookie, foundMember.id, "admin");
    try {
      const { role: marketing } = await json(rolesPath, create(memberCookie, { name: "Marketing", handle: "marketing" }), 201);
      const { role: renamed } = await json(rolePath, {
        method: "PATCH", cookie: memberCookie, body: { name: "Engineering team", handle: "eng-team" },
      });
      assert.deepEqual(renamed, { ...role, name: "Engineering team", handle: "eng-team", memberIds: [foundMember.id] });
      await expectStatus(rolePath, {
        method: "PATCH", cookie: memberCookie, body: { name: "Duplicate", handle: marketing.handle },
      }, 409);
      assert.deepEqual((await assign(role.id, foundMember.id, memberCookie, "DELETE")).role.memberIds, []);
      assert.deepEqual((await assign(role.id, foundMember.id, memberCookie, "DELETE")).role.memberIds, []);
      await assign(role.id, foundMember.id, memberCookie);
      await expectStatus(rolePath, { method: "DELETE", cookie: memberCookie }, 204);
      await expectStatus(rolePath, { method: "DELETE", cookie: memberCookie }, 204);
      await expectStatus(memberPath, { method: "PUT", cookie: memberCookie }, 404);
      const { role: replacement } = await json(rolesPath, create(memberCookie, {
        name: renamed.name, handle: renamed.handle,
      }), 201);
      assert.notEqual(replacement.id, role.id);
      await assign(replacement.id, foundMember.id, memberCookie);
      retainedRoleId = replacement.id;
      assert.deepEqual((await json(rolesPath, { cookie: memberCookie })).roles,
        [{ ...replacement, memberIds: [foundMember.id] }, marketing]);
    } finally {
      await updateRole(ownerCookie, foundMember.id, "member");
    }
    await expectStatus(rolesPath, { cookie: memberCookie }, 403);
  });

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
  const { channel: temporaryChannel } = await createChannel("temporary-agent-grant", "workspace");
  const grantlessAgent = await json("/api/agents", {
    method: "POST", cookie: memberCookie, body: { name: "Agent without grants", channelIds: [temporaryChannel.id] },
  }, 201);
  const cleared = await json(`/api/agents/${grantlessAgent.agent.id}/channels`, {
    method: "PUT", cookie: memberCookie, body: { channelIds: [] },
  });
  assert.deepEqual(cleared.agent, { ...grantlessAgent.agent, channelIds: [] });
  await expectStatus(`${channelsPath}/${temporaryChannel.id}`, {
    method: "DELETE", cookie: ownerCookie, body: { name: temporaryChannel.name },
  }, 204);
  await expectStatus(agentTools, { bearer: grantlessAgent.token });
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
  await expectStatus(agentTools, { bearer: grantlessAgent.token }, 401);
  const deniedSignIn = await request("/api/auth/sign-in/email", {
    method: "POST", body: { email: member.email, password: member.password },
  });
  assert.ok([400, 401, 403].includes(deniedSignIn.status), "a revoked member cannot start a new session");

  const retained = await json("/api/chat", { cookie: ownerCookie });
  assert.equal(retained.messages.find(({ id }) => id === reply.id).author.name, member.name);
  const revoked = (await json(accountsPath, { cookie: ownerCookie })).members.find(({ id }) => id === foundMember.id);
  assert.ok(Number.isFinite(Date.parse(revoked.revokedAt)), "the owner can see that the member was revoked");
  if (retainedRoleId) {
    const { roles } = await json(rolesPath, { cookie: ownerCookie });
    assert.deepEqual(roles.find(({ id }) => id === retainedRoleId)?.memberIds, []);
    await expectStatus(`${rolesPath}/${retainedRoleId}/members/${foundMember.id}`, { method: "PUT", cookie: ownerCookie }, 404);
  }
});
