import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assertActivitySummary } from "./demo-api.mjs";

const url = process.env.ELDSTAD_DM_TEST_URL;
const setupToken = process.env.ELDSTAD_DM_TEST_SETUP_TOKEN;
const directMessages = "/api/chat/direct-messages";
const channels = "/api/chat/channels";
const members = "/api/workspace/members";

test("pair and group DMs keep conversation history private and reuse the same participant set", {
  skip: !url && !setupToken && "Configure an empty disposable loopback workspace.",
  timeout: 45_000,
}, async () => {
  assert.ok(url && setupToken, "both DM test variables are required");
  const base = new URL(url);
  assert.match(base.protocol, /^https?:$/);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
  assert.equal(base.href, `${base.origin}/`);

  async function request(path, { method = "GET", cookie, body, fileName } = {}, status = 200) {
    const response = await fetch(new URL(path, base), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(7_000),
      headers: {
        Origin: base.origin,
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": fileName ? "application/octet-stream" : "application/json" }),
        ...(fileName && { "X-Eldstad-Filename": encodeURIComponent(fileName) }),
      },
      body: body === undefined || fileName ? body : JSON.stringify(body),
    });
    if (status !== null) assert.equal(response.status, status, `${method} ${path}`);
    return response;
  }
  const json = async (path, options, status) => (await request(path, options, status)).json();
  const session = (cookie) => json("/api/session", { cookie });
  const account = (name, alias) => ({ name, email: `${alias}@example.test`, password: randomBytes(32).toString("base64url") });
  async function signIn({ email, password }) {
    const options = { method: "POST", body: { email, password } };
    let response = await request("/api/auth/sign-in/email", options, null);
    if (response.status === 429) {
      const seconds = Number(response.headers.get("X-Retry-After") ?? 10);
      assert.ok(Number.isFinite(seconds) && seconds >= 0 && seconds <= 10);
      await response.body?.cancel();
      await delay(seconds * 1_000 + 100);
      response = await request("/api/auth/sign-in/email", options);
    }
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie, "sign-in issued a session cookie");
    await response.body?.cancel();
    return { cookie, id: (await session(cookie)).user.id };
  }

  const state = await session();
  assert.equal(state.demo, false);
  assert.equal(state.setupRequired, true, "use a fresh disposable workspace");
  await request(`${directMessages}/people`, {}, 401);
  const ownerAccount = account("Workspace owner", "owner");
  await request("/api/workspace/setup", {
    method: "POST", body: { ...ownerAccount, token: setupToken, workspaceName: "DM integration" },
  }, 201);
  const owner = await signIn(ownerAccount);
  async function join(person) {
    const { url: link } = await json("/api/workspace/invites", {
      method: "POST", cookie: owner.cookie, body: { email: person.email },
    }, 201);
    const token = new URL(link).hash.slice(1);
    await request("/api/workspace/join", { method: "POST", body: { ...person, token } }, 201);
    return signIn(person);
  }
  const alice = await join(account("Alice B", "alice"));
  const bob = await join(account("Bob C", "bob"));

  const pick = (person) => json(`${directMessages}/people`, person);
  const start = (person, peerId, status = 200) => request(directMessages, {
    method: "POST", cookie: person.cookie, body: { userId: peerId },
  }, status);
  const directory = (person) => json(channels, person);
  const listed = async (person, id) => (await directory(person)).directMessages?.find((channel) => channel.id === id);
  const setSidebarClosed = (person, id, closed, status = 204) => request(`${directMessages}/${id}/sidebar`, {
    method: "PUT", cookie: person?.cookie, body: { closed },
  }, status);
  const people = await pick(alice);
  assert.deepEqual(people.people, [
    { id: bob.id, name: "Bob C" }, { id: owner.id, name: "Workspace owner" },
  ]);
  await start(alice, alice.id, 400);
  await start(alice, randomUUID(), 404);

  const [first, reverse] = await Promise.all([start(alice, bob.id), start(bob, alice.id)]);
  const { channel } = await first.json();
  const { channel: fromBob } = await reverse.json();
  assert.equal(channel.id, fromBob.id, "concurrent starts in both directions reuse one conversation");
  assert.equal(channel.name, "Bob C");
  assert.equal(fromBob.name, "Alice B");
  assert.deepEqual(channel.direct, { peerId: bob.id, unread: false });
  assert.deepEqual(fromBob.direct, { peerId: alice.id, unread: false });
  assert.equal(channel.canManageMembers, false);
  assert.equal(channel.canManageWebhooks, false);
  assert.equal(channel.canShare, false);
  assert.equal(await listed(alice, channel.id), undefined, "an empty DM stays out of the sidebar");
  assert.equal(await listed(bob, channel.id), undefined);

  const snapshot = `/api/chat?channelId=${channel.id}`;
  const send = `/api/chat/messages?channelId=${channel.id}`;
  const read = `/api/chat/read?channelId=${channel.id}`;
  const channelPath = `${channels}/${channel.id}`;
  const fileId = randomUUID();
  const filePath = `${channelPath}/attachments/${fileId}`;
  await request(snapshot, owner, 404);
  await request(`/api/chat/events?channelId=${channel.id}`, owner, 404);
  await request(`${channelPath}/members/${owner.id}`, { method: "PUT", cookie: alice.cookie }, 403);
  await request(`${channelPath}/share`, { method: "POST", cookie: alice.cookie }, 403);
  await request(`/api/chat/webhooks?channelId=${channel.id}`, {
    method: "POST", cookie: alice.cookie, body: { name: "DM webhook" },
  }, 403);
  await request(`${channelPath}/agents`, { method: "POST", cookie: alice.cookie, body: { name: "DM agent" } }, 404);
  const defaultChannel = (await directory(alice)).defaultChannelId;
  assert.ok(!(await json(`${channels}/${defaultChannel}/references`, alice)).channels.some(({ id }) => id === channel.id));

  const file = Buffer.from("This is the DM test attachment.\n");
  const fileName = "dm-integration-note.txt";
  await request(filePath, { method: "PUT", cookie: alice.cookie, body: file, fileName });
  await request(filePath, bob, 404);
  const body = { body: "Please check the fernbridge draft.", threadId: null, idempotencyKey: randomUUID(), attachmentIds: [fileId] };
  const options = { method: "POST", cookie: alice.cookie, body };
  const { message } = await json(send, options);
  assert.equal((await json(send, options)).message.id, message.id);
  assert.equal((await listed(alice, channel.id)).direct.unread, false);
  const bobEntry = await listed(bob, channel.id);
  assert.equal(bobEntry.name, "Alice B");
  assert.equal(bobEntry.direct.unread, true);
  assert.deepEqual(bobEntry.direct.latestMessage, { body: message.body, createdAt: message.createdAt });
  assert.equal((await directory(owner)).channels.some(({ id }) => id === channel.id), false);
  assert.equal(await listed(owner, channel.id), undefined, "workspace owners have no extra access to DMs");
  assert.equal((await json(snapshot, bob)).messages[0].id, message.id);
  assert.deepEqual(Buffer.from(await (await request(filePath, bob)).arrayBuffer()), file);
  await request(filePath, owner, 404);

  await setSidebarClosed(undefined, channel.id, true, 401);
  await setSidebarClosed(owner, channel.id, true, 404);
  await setSidebarClosed(alice, defaultChannel, true, 404);
  await setSidebarClosed(bob, channel.id, true);
  await setSidebarClosed(bob, channel.id, true);
  assert.equal((await listed(bob, channel.id)).direct.sidebarClosed, true);
  assert.equal((await listed(bob, channel.id)).direct.unread, true, "closing a DM leaves read state alone");
  assert.equal((await listed(alice, channel.id)).direct.sidebarClosed, undefined, "closing a DM only affects the person closing it");
  assert.equal((await json(snapshot, bob)).messages[0].id, message.id, "a closed DM stays readable");
  assert.equal((await json(send, options)).message.id, message.id);
  assert.equal((await listed(bob, channel.id)).direct.sidebarClosed, true, "retries do not reopen a DM");

  for (const person of [alice, bob]) {
    const { results } = await json("/api/chat/search?q=fernbridge", person);
    assert.equal(results.length, 1);
    assert.equal(results[0].messageId, message.id);
    assert.equal(results[0].channelName, person === alice ? "Bob C" : "Alice B");
    assert.equal(results[0].direct, true);
    assert.deepEqual(await json(`/api/chat/resolve/messages/${message.id}`, person), { channelId: channel.id });
  }
  assert.deepEqual((await json("/api/chat/search?q=fernbridge", owner)).results, []);
  assert.deepEqual((await json(`/api/chat/search?q=fernbridge&channelId=${channel.id}`, owner)).results, []);
  await request(`/api/chat/resolve/messages/${message.id}`, owner, 404);

  await setSidebarClosed(bob, channel.id, false);
  assert.equal((await listed(bob, channel.id)).direct.sidebarClosed, undefined, "reopening by ID puts history back in the sidebar");
  await setSidebarClosed(bob, channel.id, true);
  assert.equal((await (await start(bob, alice.id)).json()).channel.id, channel.id);
  assert.equal((await listed(bob, channel.id)).direct.sidebarClosed, undefined, "opening the same recipient reopens the same DM");
  await setSidebarClosed(alice, channel.id, true);
  await request(read, { method: "POST", cookie: bob.cookie, body: { through: message.sequence, threadId: null } });
  assert.equal((await listed(bob, channel.id)).direct.unread, false);
  const { message: reply } = await json(send, {
    method: "POST", cookie: bob.cookie, body: { body: "The attachment opened on my phone.", threadId: message.id, idempotencyKey: randomUUID() },
  });
  assert.deepEqual((await listed(alice, channel.id)).direct.latestMessage, bobEntry.direct.latestMessage,
    "thread replies affect activity and unread status while the preview shows the latest top-level message");
  assert.equal((await listed(alice, channel.id)).direct.unread, true);
  assert.equal((await listed(alice, channel.id)).direct.sidebarClosed, undefined, "new replies bring the conversation back");
  const pairActivity = await json("/api/chat/activity", alice);
  assert.ok(pairActivity.threads.some((thread) => thread.threadId === message.id && thread.direct && thread.channelName === "Bob C"));
  assertActivitySummary(pairActivity, await json("/api/chat/activity/summary", alice));
  await request(`/api/chat/resolve/threads/${message.id}`, owner, 404);
  await request(read, { method: "POST", cookie: alice.cookie, body: { through: reply.sequence, threadId: message.id } });
  assert.equal((await listed(alice, channel.id)).direct.unread, false);
  assert.equal((await (await start(alice, bob.id)).json()).channel.id, channel.id);

  const carla = await join(account("Carla D", "carla"));
  const openWith = (person, userIds, status = 200) => json(directMessages, {
    method: "POST", cookie: person.cookie, body: { userIds },
  }, status);
  assert.equal((await openWith(alice, [bob.id])).channel.id, channel.id);
  await openWith(alice, [], 400);
  await openWith(alice, [bob.id, bob.id], 400);
  await openWith(alice, [bob.id, alice.id], 400);
  await openWith(alice, [bob.id, randomUUID()], 404);
  const [{ channel: group }, { channel: groupFromCarla }] = await Promise.all([
    openWith(alice, [carla.id, bob.id]), openWith(carla, [bob.id, alice.id]),
  ]);
  assert.equal(group.id, groupFromCarla.id);
  assert.notEqual(group.id, channel.id);
  assert.deepEqual(new Set(group.direct.participants.map(({ id }) => id)), new Set([alice.id, bob.id, carla.id]));
  assert.match(group.name, /Bob C/);
  assert.match(group.name, /Carla D/);
  assert.equal(group.direct.unread, false);
  for (const person of [owner, alice, bob, carla]) assert.equal(await listed(person, group.id), undefined);
  assert.equal(group.canManageMembers, false);
  assert.equal(group.canManageWebhooks, false);
  assert.equal(group.canShare, false);

  const groupPath = `${channels}/${group.id}`;
  const groupSnapshot = `/api/chat?channelId=${group.id}`;
  const groupSend = `/api/chat/messages?channelId=${group.id}`;
  const groupRead = `/api/chat/read?channelId=${group.id}`;
  const groupFile = randomUUID();
  const groupFilePath = `${groupPath}/attachments/${groupFile}`;
  await request(`${groupPath}/members/${owner.id}`, { method: "PUT", cookie: alice.cookie }, 403);
  await request(`${groupPath}/share`, { method: "POST", cookie: alice.cookie }, 403);
  await request(`/api/chat/webhooks?channelId=${group.id}`, {
    method: "POST", cookie: alice.cookie, body: { name: "Group webhook" },
  }, 403);
  await request(`${groupPath}/agents`, { method: "POST", cookie: alice.cookie, body: { name: "Group agent" } }, 404);
  const choices = await json(`${groupPath}/references`, alice);
  assert.deepEqual(new Set(choices.users.map(({ id }) => id)), new Set([bob.id, carla.id]));
  assert.ok(!(await json(`${channels}/${defaultChannel}/references`, alice)).channels.some(({ id }) => id === group.id));
  await request(groupSnapshot, owner, 404);
  await request(`${groupPath}/references`, owner, 404);
  await request(`/api/chat/events?channelId=${group.id}`, owner, 404);
  await request(groupFilePath, { method: "PUT", cookie: alice.cookie, body: file, fileName: "Group notes.txt" });

  const sendToGroup = (person, text, threadId = null, extra = {}) => json(groupSend, {
    method: "POST", cookie: person.cookie, body: { body: text, threadId, idempotencyKey: randomUUID(), ...extra },
  });
  const { message: groupRoot } = await sendToGroup(alice, "Our group is planning redwillow.", null, { attachmentIds: [groupFile] });
  for (const person of [bob, carla]) {
    const entry = (await listed(person, group.id)).direct;
    assert.equal(entry.unread, true);
    assert.deepEqual(entry.latestMessage, { body: groupRoot.body, createdAt: groupRoot.createdAt });
    assert.equal((await json(groupSnapshot, person)).messages[0].id, groupRoot.id);
    assert.deepEqual(Buffer.from(await (await request(groupFilePath, person)).arrayBuffer()), file);
    const { results } = await json("/api/chat/search?q=redwillow", person);
    assert.equal(results[0].messageId, groupRoot.id);
    assert.equal(results[0].direct, true);
    assert.deepEqual(await json(`/api/chat/resolve/messages/${groupRoot.id}`, person), { channelId: group.id });
  }
  assert.ok(!(await directory(owner)).channels.some(({ id }) => id === group.id));
  assert.equal(await listed(owner, group.id), undefined);
  assert.deepEqual((await json("/api/chat/search?q=redwillow", owner)).results, []);
  await request(`/api/chat/resolve/messages/${groupRoot.id}`, owner, 404);
  await request(groupFilePath, owner, 404);

  await request(groupRead, { method: "POST", cookie: bob.cookie, body: { through: groupRoot.sequence, threadId: null } });
  assert.equal((await listed(bob, group.id)).direct.unread, false);
  assert.equal((await listed(carla, group.id)).direct.unread, true);
  await setSidebarClosed(bob, group.id, true);
  assert.equal((await listed(bob, group.id)).direct.sidebarClosed, true);
  assert.equal((await openWith(bob, [alice.id, carla.id])).channel.id, group.id);
  assert.equal((await listed(bob, group.id)).direct.sidebarClosed, undefined);
  await setSidebarClosed(bob, group.id, true);
  const { message: groupReply } = await sendToGroup(carla, "I have the notes.", groupRoot.id);
  assert.equal((await listed(bob, group.id)).direct.sidebarClosed, undefined);
  const activity = await json("/api/chat/activity", alice);
  assert.ok(activity.threads.some((thread) => thread.threadId === groupRoot.id && thread.direct));
  assertActivitySummary(activity, await json("/api/chat/activity/summary", alice));
  assert.equal((await json(groupSnapshot, alice)).messages.find(({ id }) => id === groupReply.id)?.threadId, groupRoot.id);

  const temporaryFile = randomUUID();
  await request(`${groupPath}/attachments/${temporaryFile}`, { method: "PUT", cookie: alice.cookie, body: file, fileName });
  const { message: temporary } = await sendToGroup(alice, "", null, { attachmentIds: [temporaryFile] });
  assert.deepEqual((await listed(bob, group.id)).direct.latestMessage, { body: "", createdAt: temporary.createdAt });
  await request(`${groupPath}/messages/${temporary.id}`, { method: "DELETE", cookie: alice.cookie }, 204);
  assert.deepEqual((await listed(bob, group.id)).direct.latestMessage, { body: groupRoot.body, createdAt: groupRoot.createdAt });

  const { channel: largerGroup } = await openWith(alice, [bob.id, carla.id, owner.id]);
  assert.notEqual(largerGroup.id, group.id);
  assert.deepEqual((await json(`/api/chat?channelId=${largerGroup.id}`, owner)).messages, []);
  await request(`/api/chat/resolve/messages/${groupRoot.id}`, owner, 404);

  await request(`${members}/${bob.id}`, { method: "DELETE", cookie: owner.cookie }, 204);
  assert.ok(!(await pick(alice)).people.some(({ id }) => id === bob.id));
  await start(alice, bob.id, 404);
  await request(snapshot, bob, 401);
  await request(filePath, bob, 401);
  await request(groupSnapshot, bob, 401);
  await request(groupFilePath, bob, 401);
  await openWith(alice, [bob.id, carla.id], 404);
  const { message: afterRevocation } = await sendToGroup(alice, "The remaining group can continue.", groupRoot.id);
  assert.ok((await json(groupSnapshot, carla)).messages.some(({ id }) => id === afterRevocation.id));
  assert.equal((await json(snapshot, alice)).messages.length, 2, "the remaining participant can still read the conversation");
  await request(send, {
    method: "POST", cookie: alice.cookie, body: { body: "One more thing", threadId: null, idempotencyKey: randomUUID() },
  }, 409);
  assert.equal((await json(send, options)).message.id, message.id, "a send retry still resolves after the recipient is revoked");
});
