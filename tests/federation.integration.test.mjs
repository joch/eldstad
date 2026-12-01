import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as forwardRequest } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { askAgentAnswer, askAgentContextQuestion, askAgentDraftQuestion, askAgentSelectedText } from "./built-in-agent-provider-fixture.mjs";

const homeUrl = process.env.ELDSTAD_FEDERATION_HOME_URL;
const peerUrl = process.env.ELDSTAD_FEDERATION_PEER_URL;
const homeTarget = process.env.ELDSTAD_FEDERATION_TEST_HOME_TARGET;
const localChat = "/api/chat";
const localChannels = `${localChat}/channels`;
const peerChannels = "/api/federation/channels";
const redeemPath = "/api/federation/redeem";
const channelScope = (path, channelId) => `${path}?channelId=${channelId}`;
const messageInput = (body, threadId = null) => ({ body, threadId, idempotencyKey: randomUUID() });
const token = () => randomBytes(32).toString("base64url");

function client(config) {
  const base = new URL(config);
  assert.ok(["http:", "https:"].includes(base.protocol));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname), "use disposable loopback installations");
  assert.ok(base.pathname === "/" && !base.search && !base.hash && !base.username && !base.password);

  function request(path, { method = "GET", cookie, body, bearer, type = "application/json", headers = {} } = {}) {
    const url = new URL(path, base);
    assert.equal(url.origin, base.origin, "test requests stay on the configured installation");
    return fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: {
        Origin: base.origin,
        ...(cookie && { Cookie: cookie }),
        ...(bearer && { Authorization: `Bearer ${bearer}` }),
        ...(body !== undefined && { "Content-Type": type }),
        ...headers,
      },
      body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body),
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
    const cookie = response.headers.getSetCookie().map((entry) => entry.split(";", 1)[0]).join("; ");
    assert.ok(cookie, "sign-in issues a session cookie");
    return cookie;
  }

  return { origin: base.origin, request, expectStatus, json, signIn };
}

async function signInWorkspace(instance, setupToken, name, suffix) {
  const state = await instance.json("/api/session");
  if (state.demo) {
    const password = "eldstad-demo-password";
    const owner = await instance.signIn({ email: "johnny@example.test", password });
    const member = await instance.signIn({ email: "nora@example.test", password });
    return { owner, member };
  }

  assert.ok(setupToken && state.setupRequired, `provide a setup token and empty database for ${name}`);
  const ownerAccount = { name: `${name} owner`, email: `owner-${suffix}@example.test`, password: token() };
  const memberAccount = { name: `${name} member`, email: `member-${suffix}@example.test`, password: token() };
  await instance.expectStatus("/api/workspace/setup", {
    method: "POST", body: { ...ownerAccount, workspaceName: name, token: setupToken },
  }, 201);
  const owner = await instance.signIn(ownerAccount);
  const { url } = await instance.json("/api/workspace/invites", {
    method: "POST", cookie: owner, body: { email: memberAccount.email },
  }, 201);
  await instance.expectStatus("/api/workspace/join", {
    method: "POST", body: { ...memberAccount, token: new URL(url).hash.slice(1) },
  }, 201);
  return { owner, member: await instance.signIn(memberAccount) };
}

function postLocal(instance, cookie, channelId, body) {
  return instance.json(channelScope(`${localChat}/messages`, channelId), { method: "POST", cookie, body });
}

function snapshot(instance, cookie, channelId) {
  return instance.json(channelId ? channelScope(localChat, channelId) : localChat, { cookie });
}

async function eventually(read, verify, message) {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    const result = await read();
    if (verify(result)) return result;
    await delay(150);
  }
  assert.fail(message);
}

async function readLiveChange(response, sequence) {
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let buffer = "";
    while (!buffer.includes(`id: ${sequence}\nevent: change\n`)) {
      const { done, value } = await reader.read();
      assert.ok(!done, "the host stream receives the committed remote reply");
      buffer += value;
    }
  } finally {
    await reader.cancel();
  }
}

// The home app can listen behind this loopback relay while advertising the public test origin.
async function deliveryRelay(publicOrigin, upstreamOrigin) {
  const upstream = client(upstreamOrigin).origin;
  const publicUrl = new URL(publicOrigin);
  assert.equal(publicUrl.protocol, "http:");
  assert.equal(new URL(upstream).protocol, "http:");
  assert.notEqual(upstream, publicOrigin);
  let fault;
  const relay = createServer((incoming, outgoing) => {
    const path = incoming.url;
    if (!path?.startsWith("/") || path.startsWith("//")) {
      outgoing.writeHead(400).end();
      return;
    }
    const delivery = incoming.method === "POST" && /^\/api\/federation\/remote\/[a-f0-9-]+\/messages$/.test(path);
    const failure = delivery && fault;
    if (failure === "offline") {
      incoming.resume();
      outgoing.writeHead(503).end();
      return;
    }
    const request = forwardRequest(upstream + path, { method: incoming.method, headers: incoming.headers }, (response) => {
      if (failure === "lost response" && (response.statusCode ?? 500) < 300) {
        response.resume();
        response.once("end", () => outgoing.writeHead(503).end());
        return;
      }
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    request.on("error", () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    });
    outgoing.once("close", () => request.destroy());
    incoming.pipe(request);
  });
  await new Promise((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(Number(publicUrl.port), "127.0.0.1", resolve);
  });
  return {
    setFault(next) { fault = next; },
    close: () => new Promise((resolve) => {
      relay.close(resolve);
      relay.closeAllConnections();
    }),
  };
}

test("a workspace channel shares two-way threads only after an owner invite and stops delivery after revocation", {
  skip: !homeUrl && !peerUrl ? "Set two loopback federation test origins." : false,
  timeout: 45_000,
}, async (t) => {
  assert.ok(homeUrl && peerUrl, "configure both federation test origins");
  const home = client(homeUrl);
  const peer = client(peerUrl);
  assert.notEqual(home.origin, peer.origin, "the test requires two independent installations");
  const relay = homeTarget ? await deliveryRelay(home.origin, homeTarget) : undefined;
  const cleanups = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups) await cleanup();
    } finally {
      await relay?.close();
    }
  });
  const suffix = randomUUID().slice(0, 12);
  const [hosting, receiving] = await Promise.all([
    signInWorkspace(home, process.env.ELDSTAD_FEDERATION_HOME_SETUP_TOKEN, "Hosting test workspace", suffix),
    signInWorkspace(peer, process.env.ELDSTAD_FEDERATION_PEER_SETUP_TOKEN, "Receiving test workspace", suffix),
  ]);
  const [localHome, localPeer] = await Promise.all([snapshot(home, hosting.owner), snapshot(peer, receiving.owner)]);
  assert.notEqual(localHome.workspace.id, localPeer.workspace.id, "the two sessions belong to different databases");

  const createChannel = (name, visibility = "private") => home.json(localChannels, {
    method: "POST", cookie: hosting.owner, body: { name, description: "Federation test", visibility },
  }, 201);
  const { channel: shared } = await createChannel(`shared-${suffix}`, "workspace");
  const { channel: privateOnly } = await createChannel(`private-${suffix}`);
  const sharePath = `${localChannels}/${shared.id}/share`;
  const homeRemote = (channelId) => `/api/federation/remote/${channelId}`;
  const attachmentPath = (id) => `${localChannels}/${shared.id}/attachments/${id}`;
  const draftFile = () => ({
    method: "PUT", cookie: hosting.owner, type: "application/octet-stream", body: Buffer.from("Before sharing."),
    headers: { "X-Eldstad-Filename": "local-note.txt" },
  });
  const oldAttachment = randomUUID();
  const pendingAttachment = randomUUID();
  await home.expectStatus(attachmentPath(oldAttachment), draftFile());
  await home.expectStatus(attachmentPath(pendingAttachment), draftFile());
  const { message: earlyRoot } = await postLocal(home, hosting.owner, shared.id, {
    ...messageInput("Before the invitation was accepted."), attachmentIds: [oldAttachment],
  });
  const { message: localNote } = await postLocal(home, hosting.owner, shared.id, messageInput("Keep this local note pinned."));
  const earlyPinPath = `${localChannels}/${shared.id}/messages/${localNote.id}/pin`;
  await home.expectStatus(earlyPinPath, { method: "PUT", cookie: hosting.member, body: { pinned: true } }, 204);
  const earlyPin = (await snapshot(home, hosting.owner, shared.id)).messages.find(({ id }) => id === localNote.id).pinnedAt;
  assert.ok(Number.isFinite(Date.parse(earlyPin)));
  const { message: unrelated } = await postLocal(home, hosting.owner, privateOnly.id, messageInput("A local-only private thread."));

  await home.expectStatus(sharePath, { method: "GET", cookie: hosting.member }, 403);
  await home.expectStatus(sharePath, { method: "POST", cookie: hosting.member }, 403);
  const { url, share } = await home.json(sharePath, { method: "POST", cookie: hosting.owner }, 201);
  let revoked = false;
  cleanups.push(async () => {
    if (!revoked) await home.expectStatus(sharePath, { method: "DELETE", cookie: hosting.owner }, 204);
  });
  assert.equal((await snapshot(home, hosting.owner, shared.id)).channel.canShare, true);
  assert.equal((await snapshot(home, hosting.member, shared.id)).channel.canShare, false);
  await home.expectStatus(sharePath, { method: "DELETE", cookie: hosting.member }, 403);
  assert.equal(share.state, "pending");
  assert.ok(Date.parse(share.expiresAt) > Date.now());
  const invitation = new URL(url);
  assert.equal(invitation.origin, home.origin);
  assert.equal(invitation.pathname, "/share");
  assert.equal(invitation.search, "");
  assert.match(invitation.hash, /^#[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(await home.json(sharePath, { cookie: hosting.owner }), { share });
  await home.expectStatus(sharePath, { method: "POST", cookie: hosting.owner }, 409);
  await peer.expectStatus(peerChannels, { method: "POST", cookie: receiving.member, body: { url } }, 403);
  await home.expectStatus(homeRemote(shared.id), { bearer: invitation.hash.slice(1) }, 404);

  const { channel: mounted } = await peer.json(peerChannels, { method: "POST", cookie: receiving.owner, body: { url } }, 201);
  assert.equal(mounted.name, shared.name);
  assert.equal(mounted.origin, home.origin);
  assert.equal(mounted.workspaceName, localHome.workspace.name);
  const mountedPath = `${peerChannels}/${mounted.id}`;
  const mountedPeoplePath = `${mountedPath}/people`;
  const homePeoplePath = `${localChannels}/${shared.id}/people`;
  const { id: localPeerId, name: localPeerName, avatarId: localPeerAvatar } = localPeer.user;
  assert.deepEqual(await peer.json(mountedPeoplePath, { cookie: receiving.owner }), {
    people: [{ id: localPeerId, name: localPeerName, ...(localPeerAvatar && { avatarId: localPeerAvatar }), role: "member" }],
  });
  await peer.expectStatus(mountedPeoplePath, {}, 401);
  await peer.expectStatus(mountedPeoplePath, { cookie: receiving.member }, 404);
  await home.expectStatus(homePeoplePath, { bearer: invitation.hash.slice(1) }, 401);
  const localRoster = await home.json(homePeoplePath, { cookie: hosting.member });
  assert.ok(localRoster.people.some(({ id, role }) => id === localHome.user.id && role === "owner"));
  assert.ok(localRoster.people.every(({ id }) => id !== localPeerId));
  const getShared = () => peer.json(mountedPath, { cookie: receiving.owner });
  const sendShared = (body, status) => peer.expectStatus(`${mountedPath}/messages`, { method: "POST", cookie: receiving.owner, body }, status);
  const retryShared = (idempotencyKey, status, cookie = receiving.owner) => peer.expectStatus(
    `${mountedPath}/messages/${idempotencyKey}/retry`, { method: "POST", cookie }, status,
  );
  assert.equal((await home.json(sharePath, { cookie: hosting.owner })).share.state, "active");
  await home.expectStatus(earlyPinPath, { method: "PUT", cookie: hosting.owner, body: { pinned: false } }, 409);
  assert.equal((await snapshot(home, hosting.owner, shared.id)).messages.find(({ id }) => id === localNote.id).pinnedAt, undefined);
  await home.expectStatus(attachmentPath(randomUUID()), draftFile(), 409);
  await home.expectStatus(channelScope(`${localChat}/messages`, shared.id), {
    method: "POST", cookie: hosting.owner, body: { ...messageInput("Staged before sharing"), attachmentIds: [pendingAttachment] },
  }, 409);
  const earlierFile = await home.expectStatus(attachmentPath(oldAttachment), { cookie: hosting.owner });
  assert.equal(await earlierFile.text(), "Before sharing.");
  await home.expectStatus(attachmentPath(oldAttachment), { bearer: new URL(url).hash.slice(1) }, 401);
  const receiverDirectory = await peer.json(peerChannels, { cookie: receiving.owner });
  assert.ok(receiverDirectory.channels.some(({ id }) => id === mounted.id));
  assert.ok(!receiverDirectory.channels.some(({ name }) => name === privateOnly.name));
  assert.ok(!(await peer.json(peerChannels, { cookie: receiving.member })).channels.some(({ id }) => id === mounted.id));
  await peer.expectStatus(mountedPath, { cookie: receiving.member }, 404);

  const groupsPath = `${localChat}/channel-groups`;
  const { group } = await peer.json(groupsPath, {
    method: "POST", cookie: receiving.owner, body: { name: "Federated planning" },
  }, 201);
  const groupPath = `${groupsPath}/${group.id}`;
  cleanups.push(async () => peer.expectStatus(groupPath, { method: "DELETE", cookie: receiving.owner }, 204));
  const assignMount = (cookie, status = 204) => peer.expectStatus(`${groupPath}/channels`, {
    method: "PUT", cookie, body: { channelKey: `shared:${mounted.id}`, assigned: true },
  }, status);
  const mountedGroup = async (cookie) => (await peer.json(localChannels, { cookie })).channelGroups.find(({ id }) => id === group.id);
  await assignMount(receiving.owner);
  assert.deepEqual(await mountedGroup(receiving.owner), { ...group, channels: [`shared:${mounted.id}`] });
  assert.deepEqual(await mountedGroup(receiving.member), { ...group, canManage: false, channels: [] });

  if (localPeer.workspace.canManageSettings) {
    const { user } = await peer.json("/api/session", { cookie: receiving.member });
    const changeRole = (role) => peer.expectStatus(`/api/workspace/members/${user.id}/role`, {
      method: "PATCH", cookie: receiving.owner, body: { role },
    });
    await changeRole("owner");
    try {
      await peer.expectStatus(peerChannels, { method: "POST", cookie: receiving.member, body: { url } }, 404);
      await peer.expectStatus(mountedPath, { cookie: receiving.member }, 404);
      await peer.expectStatus(mountedPeoplePath, { cookie: receiving.member }, 404);
      await assignMount(receiving.member, 404);
      assert.deepEqual(await mountedGroup(receiving.member), { ...group, canManage: true, channels: [] });
      assert.deepEqual(await peer.json(peerChannels, { method: "POST", cookie: receiving.owner, body: { url } }, 201), { channel: mounted });
    } finally {
      await changeRole("member");
    }
  }
  await home.expectStatus(redeemPath, {
    method: "POST",
    body: { token: invitation.hash.slice(1), peerId: randomUUID(), peerName: "A different workspace", accessToken: token() },
  }, 404);

  const { channel: direct } = await createChannel(`direct-${suffix}`);
  const directSharePath = `${localChannels}/${direct.id}/share`;
  await home.expectStatus(directSharePath, { method: "POST", cookie: hosting.member }, 404);
  const { url: directInvite } = await home.json(directSharePath, { method: "POST", cookie: hosting.owner }, 201);
  cleanups.push(async () => home.expectStatus(directSharePath, { method: "DELETE", cookie: hosting.owner }, 204));
  const directClaim = {
    token: new URL(directInvite).hash.slice(1), peerId: randomUUID(), peerName: "A second workspace", accessToken: token(),
  };
  const redeemed = await home.json(redeemPath, { method: "POST", body: directClaim });
  assert.equal(redeemed.channel.id, direct.id);
  assert.deepEqual(await home.json(redeemPath, { method: "POST", body: directClaim }), redeemed);
  const directAuth = { bearer: directClaim.accessToken };
  assert.equal((await home.json(homeRemote(direct.id), directAuth)).channel.id, direct.id);
  await home.expectStatus(homeRemote(shared.id), directAuth, 404);
  await home.expectStatus(homeRemote(privateOnly.id), directAuth, 404);
  await home.expectStatus(`${homeRemote(shared.id)}/messages`, {
    method: "POST", ...directAuth,
    body: { ...messageInput("A bearer credential for a different channel."), author: { id: "separate-user", name: "A different author" } },
  }, 404);
  await home.expectStatus(`${homeRemote(direct.id)}/messages`, {
    method: "POST", ...directAuth,
    body: { ...messageInput("A thread from a different channel.", unrelated.id), author: { id: "separate-user", name: "A different author" } },
  }, 422);

  const initialShared = await getShared();
  assert.deepEqual(initialShared.channel, mounted);
  assert.deepEqual(initialShared.messages, [], "history starts when the invite is accepted");
  assert.deepEqual(initialShared.pending, []);
  const { message: hiddenReply } = await postLocal(home, hosting.owner, shared.id, messageInput("A new reply to earlier local history.", earlyRoot.id));
  const { user: localRecipient } = await snapshot(home, hosting.member, shared.id);
  const topicStart = "A new shared topic from home. ";
  const label = "@" + localRecipient.name;
  const reference = { kind: "user", id: localRecipient.id, start: topicStart.length, end: topicStart.length + label.length };
  const { message: homeRoot } = await postLocal(home, hosting.owner, shared.id, {
    ...messageInput(topicStart + label), references: [reference],
  });
  assert.deepEqual(homeRoot.references, [reference]);
  const homeActivity = await home.json(localChat + "/activity", { cookie: hosting.member });
  assert.ok(homeActivity.mentions.some(({ messageId, unread }) => messageId === homeRoot.id && unread));
  const { webhook, url: hookUrl } = await home.json(channelScope(`${localChat}/webhooks`, shared.id), {
    method: "POST", cookie: hosting.owner, body: { name: "Local deploy test" },
  }, 201);
  cleanups.push(async () => home.expectStatus(channelScope(`${localChat}/webhooks/${webhook.id}`, shared.id), {
    method: "DELETE", cookie: hosting.owner,
  }, 204));
  await home.expectStatus(hookUrl, { method: "POST", body: { text: "A bot-only local deployment." } });
  const hostAfterHook = await snapshot(home, hosting.owner, shared.id);
  const webhookRoot = hostAfterHook.messages.find(({ author }) => author.id === webhook.id);
  assert.ok(webhookRoot, "the local webhook really created a message");
  const { message: hookReply } = await postLocal(home, hosting.owner, shared.id, messageInput("A local reply to the webhook.", webhookRoot.id));
  const peerHistory = (await getShared()).messages;
  assert.deepEqual(peerHistory.map(({ id }) => id), [homeRoot.id]);
  for (const excluded of [earlyRoot, hiddenReply, unrelated, webhookRoot, hookReply]) {
    assert.ok(!peerHistory.some(({ id }) => id === excluded.id));
  }
  assert.equal(peerHistory[0].author.name, localHome.user.name);
  assert.ok(!("email" in peerHistory[0].author));
  assert.equal(peerHistory[0].body, homeRoot.body);
  assert.ok(!("references" in peerHistory[0]), "federation keeps readable text and does not export local reference identifiers");
  assert.ok(peerHistory.every((message) => !("pinnedAt" in message)), "federation does not export local pin metadata");
  const metadata = { name: `renamed-${suffix}`, description: "Updated shared channel description" };
  const { channel: renamed } = await home.json(`${localChannels}/${shared.id}`, {
    method: "PATCH", cookie: hosting.owner, body: metadata,
  });
  assert.equal(renamed.id, shared.id);
  assert.equal((await home.json(sharePath, { cookie: hosting.owner })).share.id, share.id);
  const afterRename = await getShared();
  assert.deepEqual(afterRename.channel, { ...mounted, ...metadata });
  assert.deepEqual(afterRename.messages, peerHistory);
  const refreshedDirectory = await peer.json(peerChannels, { cookie: receiving.owner });
  assert.deepEqual(refreshedDirectory.channels.find(({ id }) => id === mounted.id), afterRename.channel);
  const workspaceName = "Renamed hosting workspace " + suffix;
  const { defaultChannelId } = await home.json("/api/workspace/settings", { cookie: hosting.owner });
  await home.json("/api/workspace/settings", {
    method: "PATCH", cookie: hosting.owner, body: { name: workspaceName, defaultChannelId },
  });
  const afterWorkspaceRename = await getShared();
  assert.deepEqual(afterWorkspaceRename.channel, { ...afterRename.channel, workspaceName });
  assert.deepEqual(afterWorkspaceRename.messages, peerHistory.map((message) => ({
    ...message, author: { ...message.author, workspaceName },
  })));
  assert.deepEqual((await peer.json(peerChannels, { cookie: receiving.owner })).channels
    .find(({ id }) => id === mounted.id), afterWorkspaceRename.channel);
  const searchPath = localChat + "/search?q=shared+topic";
  const homeSearch = await home.json(searchPath, { cookie: hosting.member });
  assert.deepEqual(homeSearch.results.map(({ messageId }) => messageId), [homeRoot.id]);
  assert.deepEqual(await peer.json(searchPath, { cookie: receiving.owner }), { results: [], hasMore: false });

  const editAtHome = (messageId, body) => home.json(`${localChannels}/${shared.id}/messages/${messageId}`, {
    method: "PATCH", cookie: hosting.owner, body: { body, expectedVersion: 0 },
  });
  const { message: changed } = await editAtHome(homeRoot.id, "The home topic was corrected.");
  await editAtHome(earlyRoot.id, "An edit to earlier local history.");
  const afterEdit = (await getShared()).messages;
  assert.deepEqual(afterEdit.map(({ id }) => id), [homeRoot.id], "edits cannot expose earlier history");
  assert.equal(afterEdit[0].body, changed.body);
  assert.equal(afterEdit[0].editedAt, changed.editedAt);
  assert.equal(afterEdit[0].sequence, homeRoot.sequence);

  const rejected = [earlyRoot, unrelated, webhookRoot].map(({ id }) => messageInput("This should never be posted.", id));
  for (const input of rejected) assert.deepEqual(await (await sendShared(input, 202)).json(), { pending: true });
  await eventually(getShared,
    ({ pending }) => rejected.every(({ idempotencyKey }) =>
      pending.some((item) => item.idempotencyKey === idempotencyKey && item.status === "rejected")),
    "the home rejects replies to roots outside shared human-authored history");
  await retryShared(rejected[0].idempotencyKey, 422);
  await retryShared(randomUUID(), 404);

  const replyInput = messageInput("A single reply from the other workspace.", homeRoot.id);
  const lastHome = await snapshot(home, hosting.owner, shared.id);
  const stream = await home.expectStatus(`${channelScope(`${localChat}/events`, shared.id)}&after=${lastHome.cursor}`, { cookie: hosting.owner });
  try {
    assert.deepEqual(await (await sendShared(replyInput, 202)).json(), { pending: true });
    const settled = await eventually(getShared, ({ messages, pending }) => messages.some(({ body }) => body === replyInput.body)
      && !pending.some(({ idempotencyKey }) => idempotencyKey === replyInput.idempotencyKey), "the remote reply is committed and removed from the queue");
    assert.deepEqual(await (await sendShared(replyInput, 200)).json(), { pending: false });
    assert.deepEqual(await (await retryShared(replyInput.idempotencyKey, 200)).json(), { pending: false });
    await retryShared(replyInput.idempotencyKey, 404, receiving.member);
    await sendShared({ ...replyInput, body: "Changing the text cannot reuse the send ID." }, 409);
    const replies = (await snapshot(home, hosting.owner, shared.id)).messages.filter(({ body }) => body === replyInput.body);
    assert.equal(replies.length, 1, "a retried send commits exactly once");
    assert.equal(replies[0].threadId, homeRoot.id);
    assert.equal(replies[0].author.name, localPeer.user.name);
    assert.equal(replies[0].author.workspaceName, localPeer.workspace.name);
    assert.ok(!("email" in replies[0].author));
    await readLiveChange(stream, replies[0].sequence);
    assert.deepEqual(settled.messages.map(({ id }) => id), [homeRoot.id, replies[0].id]);
  } finally {
    if (!stream.body.locked) await stream.body.cancel();
  }

  const remoteRootInput = messageInput("A topic started in the receiving workspace.");
  await sendShared(remoteRootInput, 202);
  const hostAfterRemote = await eventually(() => snapshot(home, hosting.owner, shared.id),
    ({ messages }) => messages.some(({ body }) => body === remoteRootInput.body), "the home receives a root posted in the remote workspace");
  const remoteRoot = hostAfterRemote.messages.find(({ body }) => body === remoteRootInput.body);
  assert.ok(remoteRoot);
  const { message: hostReply } = await postLocal(home, hosting.owner, shared.id, messageInput("The host can reply to the remote topic.", remoteRoot.id));
  assert.ok((await getShared()).messages.some(({ id, threadId }) => id === hostReply.id && threadId === remoteRoot.id));

  const setPostingPolicy = (postingPolicy) => home.json(`${localChannels}/${shared.id}`, {
    method: "PATCH", cookie: hosting.owner, body: { ...metadata, postingPolicy },
  });
  await setPostingPolicy("moderators");
  assert.equal((await getShared()).channel.canPost, false);
  const blockedRoot = messageInput("A remote top-level post in a restricted channel.");
  const allowedReply = messageInput("A remote reply while top-level posting is restricted.", homeRoot.id);
  await sendShared(blockedRoot, 202);
  await sendShared(allowedReply, 202);
  await eventually(getShared, ({ messages, pending }) =>
    messages.some(({ body, threadId }) => body === allowedReply.body && threadId === homeRoot.id)
    && pending.some(({ idempotencyKey, status, error }) => idempotencyKey === blockedRoot.idempotencyKey
      && status === "rejected" && /Only moderators/.test(error)), "the restricted post is rejected and the subsequent reply is delivered");
  assert.ok(!(await snapshot(home, hosting.owner, shared.id)).messages.some(({ body }) => body === blockedRoot.body));
  await setPostingPolicy("everyone");
  assert.notEqual((await getShared()).channel.canPost, false);

  if (process.env.ELDSTAD_FEDERATION_AGENT_TEST === "true") {
    const { message: selected } = await postLocal(home, hosting.owner, shared.id, messageInput(askAgentSelectedText, remoteRoot.id));
    const origin = { kind: "shared", channelId: mounted.id, threadId: remoteRoot.id, messageId: selected.id, surface: "chat" };
    await peer.json("/api/personal-agent", { method: "PUT", cookie: receiving.owner, body: { name: "Agent" } });
    const ask = (question, context = origin, cookie = receiving.owner) => ({ method: "POST", cookie,
      body: { question, origin: context, idempotencyKey: randomUUID() } });
    const path = "/api/personal-agent/runs";
    await peer.expectStatus(path, ask(askAgentContextQuestion, origin, receiving.member), 404);
    await peer.expectStatus(path, ask(askAgentContextQuestion, { ...origin, messageId: earlyRoot.id }), 404);
    const askAndWait = async (question) => {
      const { run } = await peer.json(path, ask(question), 202);
      const result = await eventually(() => peer.json(`${path}/${run.id}`, { cookie: receiving.owner }),
        ({ run }) => run.status === "succeeded" || run.status === "failed", "the attached shared-thread run completes");
      assert.equal(result.run.status, "succeeded", result.run.error);
      return result.run;
    };
    assert.equal((await askAndWait(askAgentContextQuestion)).answer, askAgentAnswer);
    const drafted = await askAndWait(askAgentDraftQuestion);
    assert.equal(drafted.writingDraft.text, "Thanks for confirming Alder.");
    assert.equal(drafted.writingDraft.thread, undefined);
  }

  const removeAtHome = (id) => home.expectStatus(`${localChannels}/${shared.id}/messages/${id}`, {
    method: "DELETE", cookie: hosting.owner,
  }, 204);
  await removeAtHome(earlyRoot.id);
  await removeAtHome(hostReply.id);
  await removeAtHome(homeRoot.id);
  const afterDelete = (await getShared()).messages;
  assert.ok(!afterDelete.some(({ id }) => [earlyRoot.id, hiddenReply.id, hostReply.id].includes(id)));
  const placeholder = afterDelete.find(({ id }) => id === homeRoot.id);
  assert.ok(placeholder?.deleted);
  assert.equal(placeholder.body, "");
  assert.ok(afterDelete.some(({ body, threadId }) => body === replyInput.body && threadId === homeRoot.id));
  const continuation = messageInput("The shared discussion is still open.", homeRoot.id);
  await sendShared(continuation, 202);
  await eventually(getShared, ({ messages }) => messages.some(({ body }) => body === continuation.body),
    "the peer can reply to a deleted root that still has visible replies");

  if (relay) {
    const offlinePost = messageInput("The first queued message.");
    const offlineReply = messageInput("The queued reply behind it.", homeRoot.id);
    relay.setFault("offline");
    try {
      for (const input of [offlinePost, offlineReply]) await sendShared(input, 202);
      await eventually(getShared, ({ pending }) => [offlinePost, offlineReply].every(({ idempotencyKey }) =>
        pending.some((item) => item.idempotencyKey === idempotencyKey && item.status === "pending" && item.delayed)),
      "the failed message and the reply blocked behind it are both reported as delayed");
      assert.ok(!(await snapshot(home, hosting.owner, shared.id)).messages.some(({ body }) => body === offlinePost.body));

      relay.setFault("lost response");
      assert.deepEqual(await (await retryShared(offlineReply.idempotencyKey, 202)).json(), { pending: true });
      const readHome = () => snapshot(home, hosting.owner, shared.id);
      const committed = await eventually(readHome, ({ messages }) => messages.some(({ body }) => body === offlinePost.body),
        "retrying the reply also tries the earlier queued message");
      assert.ok(!committed.messages.some(({ body }) => body === offlineReply.body));
      assert.ok((await getShared()).pending.some(({ idempotencyKey }) => idempotencyKey === offlinePost.idempotencyKey),
        "the sender keeps the message pending until the home acknowledges it");

      relay.setFault(undefined);
      await retryShared(offlineReply.idempotencyKey, 202);
      await eventually(getShared, ({ messages, pending }) => messages.some(({ body }) => body === offlineReply.body)
        && !pending.some(({ idempotencyKey }) => [offlinePost.idempotencyKey, offlineReply.idempotencyKey].includes(idempotencyKey)),
      "both queued messages settle after the home recovers");
      assert.deepEqual((await readHome()).messages.filter(({ body }) => [offlinePost.body, offlineReply.body].includes(body)).map(({ body }) => body),
        [offlinePost.body, offlineReply.body], "the lost response and retries do not duplicate the message or reorder the queue");
    } finally {
      relay.setFault(undefined);
    }
  }

  await home.expectStatus(sharePath, { method: "DELETE", cookie: hosting.owner }, 204);
  revoked = true;
  const { message: afterRevocation } = await postLocal(home, hosting.owner, shared.id, messageInput("Only local members can see this now."));
  await peer.expectStatus(mountedPath, { cookie: receiving.owner }, 404);
  await peer.expectStatus(mountedPeoplePath, { cookie: receiving.owner }, 404);
  assert.ok(!(await peer.json(peerChannels, { cookie: receiving.owner })).channels.some(({ id }) => id === mounted.id));
  const denied = messageInput("Revoked peer has no write access.", homeRoot.id);
  await sendShared(denied, 404);
  await retryShared(replyInput.idempotencyKey, 404);
  const preserved = await snapshot(home, hosting.owner, shared.id);
  assert.equal(preserved.messages.find(({ id }) => id === localNote.id).pinnedAt, earlyPin);
  assert.ok(preserved.messages.some(({ id }) => id === afterRevocation.id));
  assert.ok(preserved.messages.some(({ id }) => id === remoteRoot.id));
  assert.ok(!preserved.messages.some(({ body }) => body === denied.body));
});
