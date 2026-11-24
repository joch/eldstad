import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

const url = process.env.ELDSTAD_DM_TEST_URL;
const setupToken = process.env.ELDSTAD_DM_TEST_SETUP_TOKEN;
const directMessages = "/api/chat/direct-messages";
const channels = "/api/chat/channels";
const members = "/api/workspace/members";

test("two teammates can start one private DM, read and search its thread, and share an attachment", {
  skip: !url && !setupToken && "Configure an empty disposable loopback workspace.",
  timeout: 30_000,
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
    assert.equal(response.status, status, `${method} ${path}`);
    return response;
  }
  const json = async (path, options, status) => (await request(path, options, status)).json();
  const session = (cookie) => json("/api/session", { cookie });
  const account = (name, alias) => ({ name, email: `${alias}@example.test`, password: randomBytes(32).toString("base64url") });
  async function signIn({ email, password }) {
    const response = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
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
  assert.equal((await directory(owner)).channels.some(({ id }) => id === channel.id), false);
  assert.equal(await listed(owner, channel.id), undefined, "workspace owners have no extra access to DMs");
  assert.equal((await json(snapshot, bob)).messages[0].id, message.id);
  assert.deepEqual(Buffer.from(await (await request(filePath, bob)).arrayBuffer()), file);
  await request(filePath, owner, 404);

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

  await request(read, { method: "POST", cookie: bob.cookie, body: { through: message.sequence, threadId: null } });
  assert.equal((await listed(bob, channel.id)).direct.unread, false);
  const { message: reply } = await json(send, {
    method: "POST", cookie: bob.cookie, body: { body: "The attachment opened on my phone.", threadId: message.id, idempotencyKey: randomUUID() },
  });
  assert.equal((await listed(alice, channel.id)).direct.unread, true);
  const { threads } = await json("/api/chat/activity", alice);
  assert.ok(threads.some((thread) => thread.threadId === message.id && thread.direct && thread.channelName === "Bob C"));
  await request(`/api/chat/resolve/threads/${message.id}`, owner, 404);
  await request(read, { method: "POST", cookie: alice.cookie, body: { through: reply.sequence, threadId: message.id } });
  assert.equal((await listed(alice, channel.id)).direct.unread, false);
  assert.equal((await (await start(alice, bob.id)).json()).channel.id, channel.id);

  await request(`${members}/${bob.id}`, { method: "DELETE", cookie: owner.cookie }, 204);
  assert.ok(!(await pick(alice)).people.some(({ id }) => id === bob.id));
  await start(alice, bob.id, 404);
  await request(snapshot, bob, 401);
  await request(filePath, bob, 401);
  assert.equal((await json(snapshot, alice)).messages.length, 2, "the remaining participant can still read the conversation");
  await request(send, {
    method: "POST", cookie: alice.cookie, body: { body: "One more thing", threadId: null, idempotencyKey: randomUUID() },
  }, 409);
  assert.equal((await json(send, options)).message.id, message.id, "a send retry still resolves after the recipient is revoked");
});
