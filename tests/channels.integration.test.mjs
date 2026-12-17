import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const directory = `${chat}/channels`;
const origin = new URL(process.env.ELDSTAD_TEST_URL ?? "http://localhost:4178").origin;
const scoped = (path, channelId) => `${path}?channelId=${channelId}`;
const settings = (channelId) => scoped(`${chat}/webhooks`, channelId);
const roster = (channelId) => `${directory}/${channelId}/members`;
const people = (channelId) => `${directory}/${channelId}/people`;
const agents = (channelId) => `${directory}/${channelId}/agents`;
const resolve = (kind, id) => `${chat}/resolve/${kind}/${id}`;

function snapshot(cookie, channelId) {
  return json(channelId ? scoped(chat, channelId) : chat, { cookie });
}

async function send(cookie, channelId, body, threadId = null) {
  const result = await json(scoped(`${chat}/messages`, channelId), {
    method: "POST", cookie, body: { body, threadId, idempotencyKey: randomUUID() },
  });
  return result.message;
}

async function callAgent(token, tool, body, expectedStatus = 200) {
  const response = await fetch(new URL(`/api/v1/agent/tools/${tool}`, origin), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, expectedStatus, tool);
  return response.json();
}

async function subscribe(cookie, channelId, after) {
  const response = await request(`${scoped(`${chat}/events`, channelId)}&after=${after}`, { cookie });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    async frame() {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffer += value;
      }
      const end = buffer.indexOf("\n\n");
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return frame;
    },
    cancel: () => reader.cancel(),
  };
}

test("owners can reorder channel groups for everyone without changing their membership", async (t) => {
  const [owner, member] = await signInDemo();
  const base = `${chat}/channel-groups`;
  const groupIds = async (cookie) => (await json(directory, { cookie })).channelGroups.map(({ id }) => id);
  const reorder = async (cookie, expectedGroupIds, groupIds, status) => {
    const response = await request(`${base}/order`, { method: "PUT", cookie, body: { expectedGroupIds, groupIds } });
    assert.equal(response.status, status);
  };
  const existing = await groupIds(owner);
  const suffix = randomUUID().slice(0, 8);
  const created = [];
  t.after(async () => {
    for (const id of created) assert.equal((await request(`${base}/${id}`, { method: "DELETE", cookie: owner })).status, 204);
  });
  const create = async (name) => {
    const { group } = await json(base, { method: "POST", cookie: owner, body: { name: `${name}-${suffix}` } }, 201);
    created.push(group.id);
    return group.id;
  };
  const work = await create("work");
  const notices = await create("notifications");
  const original = [...existing, work, notices];
  const next = [notices, ...existing, work];
  assert.deepEqual(await groupIds(owner), original, "new groups are appended, not alphabetized");
  await reorder(undefined, original, next, 401);
  await reorder(member, original, next, 403);
  await reorder(owner, original, [randomUUID(), ...next.slice(1)], 400);
  await reorder(owner, original, [work, ...next.slice(1)], 400);
  assert.deepEqual(await groupIds(member), original);
  await reorder(owner, original, next, 204);
  assert.deepEqual(await groupIds(owner), next);
  assert.deepEqual(await groupIds(member), next, "a different user's directory uses the same order");
  await reorder(owner, original, next, 409);
  await reorder(owner, next, next, 204);
  await json(`${base}/${notices}`, { method: "PATCH", cookie: owner, body: { name: `z-notices-${suffix}` } });
  assert.deepEqual(await groupIds(member), next, "renaming a group preserves its position");
});

test("channel readers can see only the people with active access", async () => {
  const [owner, member] = await signInDemo();
  const [home, teammate] = await Promise.all([snapshot(owner), snapshot(member)]);
  const suffix = randomUUID().slice(0, 12);
  const { channel: privateChannel } = await json(directory, {
    method: "POST", cookie: owner, body: { name: `roster-${suffix}`, visibility: "private" },
  }, 201);
  const ownerPerson = { id: home.user.id, name: home.user.name, avatarId: home.user.avatarId, role: "owner" };
  const memberPerson = { id: teammate.user.id, name: teammate.user.name, avatarId: teammate.user.avatarId, role: "member" };
  for (const person of [ownerPerson, memberPerson]) if (person.avatarId === undefined) delete person.avatarId;

  assert.equal((await request(people(privateChannel.id))).status, 401);
  assert.deepEqual(await json(people(privateChannel.id), { cookie: member }, 404), await json(people(randomUUID()), { cookie: member }, 404));
  assert.deepEqual(await json(people(privateChannel.id), { cookie: owner }), { people: [ownerPerson] });
  const workspace = await json(people(home.channel.id), { cookie: member });
  assert.deepEqual(workspace.people.find(({ id }) => id === memberPerson.id), memberPerson);
  assert.ok(workspace.people.some(({ id }) => id === ownerPerson.id));

  const grant = `${roster(privateChannel.id)}/${teammate.user.id}`;
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);
  assert.deepEqual(await json(people(privateChannel.id), { cookie: member }), { people: [ownerPerson, memberPerson] });
  assert.equal((await request(roster(privateChannel.id), { cookie: member })).status, 403);
  assert.equal((await request(`${directory}/${privateChannel.id}/archive`, {
    method: "PATCH", cookie: owner, body: { archived: true },
  })).status, 200);
  assert.deepEqual(await json(people(privateChannel.id), { cookie: member }), { people: [ownerPerson, memberPerson] });
  assert.equal((await request(`${directory}/${privateChannel.id}/archive`, {
    method: "PATCH", cookie: owner, body: { archived: false },
  })).status, 200);
  assert.equal((await request(grant, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await request(people(privateChannel.id), { cookie: member })).status, 404);
  assert.deepEqual(await json(people(privateChannel.id), { cookie: owner }), { people: [ownerPerson] });

  const { channel: direct } = await json(`${chat}/direct-messages`, {
    method: "POST", cookie: owner, body: { userId: teammate.user.id },
  });
  assert.equal((await request(people(direct.id), { cookie: owner })).status, 404);
});

test("channel directory state keeps badges current and honors room access", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await snapshot(member);
  const state = (cookie) => json(`${directory}/state`, { cookie });
  const { channel } = await json(directory, { method: "POST", cookie: owner, body: {
    name: `state-${randomUUID().slice(0, 12)}`, visibility: "private",
  } }, 201);
  const room = async (cookie = member) => {
    const entry = (await state(cookie)).rooms.find(({ id }) => id === channel.id);
    if (!entry) return;
    const { unreadCursor, ...badge } = entry;
    assert.ok(Number.isSafeInteger(unreadCursor));
    return badge;
  };
  const expected = (unread, archived = false) => ({ id: channel.id, unread, archived });
  const grant = `${roster(channel.id)}/${user.id}`;

  assert.equal((await request(`${directory}/state`)).status, 401);
  assert.equal(await room(), undefined);
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);
  assert.deepEqual(await room(), expected(false));

  const root = await send(owner, channel.id, "This should add a badge without opening the room.");
  assert.deepEqual(await room(), expected(true));
  assert.deepEqual(await room(owner), expected(false));
  await json(scoped(`${chat}/read`, channel.id), {
    method: "POST", cookie: member, body: { threadId: null, through: root.sequence },
  });
  await send(owner, channel.id, "A reply should not change the room badge.", root.id);
  assert.deepEqual(await room(), expected(false));

  const next = await send(owner, channel.id, "A deleted root should stop counting.");
  assert.deepEqual(await room(), expected(true));
  assert.equal((await request(`${directory}/${channel.id}/messages/${next.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.deepEqual(await room(), expected(false));
  await send(owner, channel.id, "Archived rooms should not show unread badges.");
  const archive = (archived) => request(`${directory}/${channel.id}/archive`, { method: "PATCH", cookie: owner, body: { archived } });
  assert.equal((await archive(true)).status, 200);
  assert.deepEqual(await room(), expected(false, true));
  assert.equal((await archive(false)).status, 200);
  assert.equal((await request(grant, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal(await room(), undefined);

  const { channel: direct } = await json(`${chat}/direct-messages`, { method: "POST", cookie: owner, body: { userId: user.id } });
  await send(owner, direct.id, "A direct conversation should keep its preview and unread state.");
  const full = await json(directory, { cookie: member });
  const latest = await state(member);
  assert.equal(latest.defaultChannelId, full.defaultChannelId);
  assert.equal(latest.profileVersion, full.profileVersion);
  assert.deepEqual(latest.directMessages, full.directMessages);
  assert.equal(latest.directMessages.find(({ id }) => id === direct.id).direct.unread, true);
});

test("removing a private channel member closes their idle live stream", async (t) => {
  const [owner, member] = await signInDemo();
  const { user } = await snapshot(member);
  const { channel } = await json(directory, { method: "POST", cookie: owner, body: {
    name: `live-${randomUUID().slice(0, 12)}`, visibility: "private",
  } }, 201);
  const grant = `${roster(channel.id)}/${user.id}`;
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);
  const { cursor } = await snapshot(member, channel.id);
  const events = await subscribe(member, channel.id, cursor);
  t.after(() => events.cancel());
  assert.equal(await events.frame(), ": connected");

  assert.equal((await request(grant, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal(await events.frame(), undefined);
  assert.equal((await request(scoped(`${chat}/events`, channel.id), { cookie: member })).status, 404);
});

test("channel members share durable pins and can pin exact replies", async (t) => {
  const [owner, member] = await signInDemo();
  const { user, channel: home } = await snapshot(member);
  const { channel } = await json(directory, { method: "POST", cookie: owner, body: {
    name: `pins-${randomUUID().slice(0, 12)}`, visibility: "private",
  } }, 201);
  const root = await send(owner, channel.id, "The release checklist.");
  const reply = await send(owner, channel.id, "The cutover starts at noon.", root.id);
  const messagePath = (channelId, messageId) => `${directory}/${channelId}/messages/${messageId}`;
  const pin = (cookie, channelId, messageId, pinned) =>
    request(messagePath(channelId, messageId) + "/pin", { method: "PUT", cookie, body: { pinned } });

  assert.equal((await pin(undefined, channel.id, root.id, true)).status, 401);
  assert.equal((await pin(member, channel.id, root.id, true)).status, 404);
  assert.equal((await pin(owner, home.id, root.id, true)).status, 404);
  assert.equal((await pin(owner, channel.id, root.id, "yes")).status, 400);
  assert.equal((await request(`${roster(channel.id)}/${user.id}`, { method: "PUT", cookie: owner })).status, 204);
  const initial = await snapshot(member, channel.id);
  const events = await subscribe(owner, channel.id, initial.cursor);
  t.after(() => events.cancel());
  assert.equal(await events.frame(), ": connected");

  const results = await Promise.all([pin(member, channel.id, reply.id, true), pin(member, channel.id, reply.id, true)]);
  assert.deepEqual(results.map(({ status }) => status), [204, 204]);
  const pinned = await snapshot(owner, channel.id);
  assert.equal(pinned.cursor, initial.cursor + 1);
  assert.match(await events.frame(), /event: change/);
  const timestamp = pinned.messages.find(({ id }) => id === reply.id).pinnedAt;
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.equal((await snapshot(member, channel.id)).messages.find(({ id }) => id === reply.id).pinnedAt, timestamp);
  assert.deepEqual(await json(resolve("messages", reply.id), { cookie: member }), { channelId: channel.id });
  assert.equal((await pin(owner, channel.id, reply.id, true)).status, 204);
  assert.deepEqual(await snapshot(owner, channel.id), pinned, "pinning twice preserves the original timestamp and cursor");
  assert.equal((await pin(member, channel.id, reply.id, false)).status, 204);
  const unpinned = await snapshot(owner, channel.id);
  assert.equal(unpinned.cursor, pinned.cursor + 1);
  assert.equal(unpinned.messages.find(({ id }) => id === reply.id).pinnedAt, undefined);
  assert.equal((await pin(member, channel.id, reply.id, false)).status, 204);
  assert.equal((await snapshot(owner, channel.id)).cursor, unpinned.cursor);

  assert.equal((await pin(member, channel.id, root.id, true)).status, 204);
  const archive = (archived) => request(`${directory}/${channel.id}/archive`, { method: "PATCH", cookie: owner, body: { archived } });
  assert.equal((await archive(true)).status, 200);
  assert.equal((await pin(owner, channel.id, root.id, false)).status, 409);
  assert.ok((await snapshot(member, channel.id)).messages.find(({ id }) => id === root.id).pinnedAt);
  assert.equal((await archive(false)).status, 200);
  assert.equal((await request(messagePath(channel.id, root.id), { method: "DELETE", cookie: owner })).status, 204);
  const deletedRoot = (await snapshot(member, channel.id)).messages.find(({ id }) => id === root.id);
  assert.equal(deletedRoot.deleted, true);
  assert.equal(deletedRoot.pinnedAt, undefined);
  assert.equal((await pin(member, channel.id, root.id, true)).status, 404);
  assert.equal((await pin(member, channel.id, reply.id, true)).status, 204, "a live reply still has an exact permalink after its root is removed");

  const { channel: direct } = await json(`${chat}/direct-messages`, { method: "POST", cookie: owner, body: { userId: user.id } });
  const directMessage = await send(owner, direct.id, "This belongs to a direct conversation.");
  assert.equal((await pin(owner, direct.id, directMessage.id, true)).status, 404);
  assert.equal((await snapshot(owner, direct.id)).messages[0].pinnedAt, undefined);
});

test("channels isolate membership, links, live updates, webhooks, and agent grants", async (t) => {
  const [owner, member] = await signInDemo();
  const suffix = randomUUID().slice(0, 12);
  const ownerHome = await snapshot(owner);
  const memberHome = await snapshot(member);
  assert.equal(ownerHome.channel.id, memberHome.channel.id);
  const { user: teammate } = memberHome;
  const baseDirectory = await json(directory, { cookie: owner });
  assert.equal(baseDirectory.defaultChannelId, ownerHome.channel.id);
  assert.equal(baseDirectory.canCreateChannel, true);
  assert.equal((await json(directory, { cookie: member })).canCreateChannel, false);

  const workspaceInput = { name: `shared-${suffix}`, description: "Workspace-wide channel", visibility: "workspace" };
  const privateInput = { name: `private-${suffix}`, description: "Owner-controlled channel", visibility: "private" };
  assert.equal((await request(directory, { method: "POST", cookie: member, body: workspaceInput })).status, 403);
  const { channel: shared } = await json(directory, { method: "POST", cookie: owner, body: workspaceInput }, 201);
  const { channel: hidden } = await json(directory, { method: "POST", cookie: owner, body: privateInput }, 201);
  assert.equal((await request(directory, { method: "POST", cookie: owner, body: privateInput })).status, 409);
  assert.equal(shared.visibility, "workspace");
  assert.equal(hidden.visibility, "private");
  assert.equal(hidden.canManageMembers, true);
  assert.equal(hidden.canManageWebhooks, true);

  const memberDirectory = await json(directory, { cookie: member });
  assert.equal(memberDirectory.defaultChannelId, memberHome.channel.id);
  assert.ok(memberDirectory.channels.some(({ id }) => id === shared.id));
  assert.ok(!memberDirectory.channels.some(({ id }) => id === hidden.id));
  assert.equal((await snapshot(member)).channel.id, memberHome.channel.id);
  assert.equal((await snapshot(member, shared.id)).channel.canManageWebhooks, false);
  assert.equal((await request(scoped(chat, hidden.id), { cookie: member })).status, 404);
  assert.equal((await request(`${scoped(`${chat}/events`, hidden.id)}&after=0`, { cookie: member })).status, 404);
  assert.equal((await request(roster(hidden.id), { cookie: member })).status, 404);
  assert.equal((await request(settings(hidden.id), { cookie: member })).status, 404);
  assert.equal((await request(agents(hidden.id), { cookie: member })).status, 404);
  assert.equal((await request(`${roster(hidden.id)}/${ownerHome.user.id}`, { method: "DELETE", cookie: owner })).status, 409);
  const rosterForOwner = () => json(roster(hidden.id), { cookie: owner });
  const initialRoster = (await rosterForOwner()).members;
  assert.equal(initialRoster.find(({ id }) => id === ownerHome.user.id).role, "owner");
  assert.equal(initialRoster.find(({ id }) => id === teammate.id).role, null);

  const sharedRoot = await send(member, shared.id, "A workspace-visible thread.");
  const hiddenRoot = await send(owner, hidden.id, "This thread starts private.");
  assert.equal(sharedRoot.sequence, hiddenRoot.sequence, "fresh channels have independent cursors");
  assert.deepEqual(await json(resolve("threads", hiddenRoot.id), { cookie: owner }), { channelId: hidden.id });
  for (const kind of ["threads", "messages"]) {
    const unavailable = await json(resolve(kind, hiddenRoot.id), { cookie: member }, 404);
    const missing = await json(resolve(kind, randomUUID()), { cookie: member }, 404);
    assert.deepEqual(unavailable, missing);
  }
  const wrongThread = { body: "Wrong channel.", threadId: hiddenRoot.id, idempotencyKey: randomUUID() };
  assert.equal((await request(scoped(`${chat}/messages`, shared.id), { method: "POST", cookie: owner, body: wrongThread })).status, 404);
  assert.equal((await request(scoped(`${chat}/read`, shared.id), {
    method: "POST", cookie: owner, body: { threadId: hiddenRoot.id, through: hiddenRoot.sequence },
  })).status, 404);

  const grant = `${roster(hidden.id)}/${teammate.id}`;
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);
  assert.equal((await request(grant, { method: "PUT", cookie: owner })).status, 204);
  assert.equal((await request(grant, { method: "DELETE", cookie: member })).status, 403);
  assert.equal((await request(roster(hidden.id), { cookie: member })).status, 403);
  assert.equal((await rosterForOwner()).members.find(({ id }) => id === teammate.id).role, "member");
  assert.ok((await json(directory, { cookie: member })).channels.some(({ id }) => id === hidden.id));
  assert.deepEqual(await json(resolve("threads", hiddenRoot.id), { cookie: member }), { channelId: hidden.id });
  assert.ok((await snapshot(member, hidden.id)).messages.some(({ id }) => id === hiddenRoot.id));
  const hiddenReply = await send(member, hidden.id, "A reply written with access.", hiddenRoot.id);
  assert.deepEqual(await json(resolve("messages", hiddenReply.id), { cookie: member }), { channelId: hidden.id });
  assert.equal((await request(resolve("threads", hiddenReply.id), { cookie: member })).status, 404);

  const mark = { method: "POST", cookie: member, body: { threadId: null, through: sharedRoot.sequence } };
  assert.equal((await json(scoped(`${chat}/read`, shared.id), mark)).through, sharedRoot.sequence);
  assert.equal((await snapshot(member, shared.id)).readPositions[shared.id], sharedRoot.sequence);
  assert.equal((await snapshot(member, hidden.id)).readPositions[hidden.id] ?? 0, 0);
  assert.equal((await json(scoped(`${chat}/read`, hidden.id), mark)).through, hiddenRoot.sequence);
  assert.equal((await snapshot(member, hidden.id)).readPositions[hidden.id], hiddenRoot.sequence);

  const hook = await json(settings(hidden.id), {
    method: "POST", cookie: owner, body: { name: `Private deploys ${suffix}` },
  }, 201);
  const webhooksPath = `${chat}/webhooks/${hook.webhook.id}`;
  t.after(async () => {
    assert.equal((await request(scoped(webhooksPath, hidden.id), { method: "DELETE", cookie: owner })).status, 204);
  });
  assert.ok((await json(settings(hidden.id), { cookie: owner })).webhooks.some(({ id }) => id === hook.webhook.id));
  assert.ok(!(await json(settings(shared.id), { cookie: owner })).webhooks.some(({ id }) => id === hook.webhook.id));
  assert.equal((await request(settings(hidden.id), { cookie: member })).status, 403);
  assert.equal((await request(scoped(`${webhooksPath}/rotate`, shared.id), { method: "POST", cookie: owner, body: {} })).status, 404);
  assert.equal((await request(scoped(webhooksPath, shared.id), { method: "DELETE", cookie: owner })).status, 404);
  assert.equal((await request(hook.url, {
    method: "POST", body: { text: "Private deploy complete.", channel: `#${shared.name}` },
  })).status, 200);
  assert.ok((await snapshot(owner, hidden.id)).messages.some(({ author }) => author.id === hook.webhook.id));
  assert.ok(!(await snapshot(owner, shared.id)).messages.some(({ author }) => author.id === hook.webhook.id));

  const registerAgent = (cookie, channelId, name) => json(agents(channelId), { method: "POST", cookie, body: { name } }, 201);
  const [sender, privateAgent, workspaceAgent] = await Promise.all([
    registerAgent(owner, hidden.id, `Sender ${suffix}`),
    registerAgent(member, hidden.id, `Private agent ${suffix}`),
    registerAgent(member, shared.id, `Workspace agent ${suffix}`),
  ]);
  t.after(async () => {
    assert.equal((await request(`${agents(hidden.id)}/${sender.agent.id}`, { method: "DELETE", cookie: owner })).status, 204);
    assert.equal((await request(`${agents(shared.id)}/${workspaceAgent.agent.id}`, { method: "DELETE", cookie: member })).status, 204);
  });
  const readPrivate = { threadRef: hiddenRoot.id };
  assert.equal((await callAgent(privateAgent.token, "eldstad_read_thread", readPrivate)).root.id, hiddenRoot.id);
  await callAgent(workspaceAgent.token, "eldstad_read_thread", readPrivate, 404);
  await callAgent(privateAgent.token, "eldstad_read_thread", { threadRef: sharedRoot.id }, 404);
  const { handoff } = await callAgent(sender.token, "eldstad_create_handoff", {
    threadRef: hiddenRoot.id, recipientId: teammate.id, summary: "A scoped agent handoff.", request: "Check this private deploy.", idempotencyKey: randomUUID(),
  });
  assert.deepEqual(await json(resolve("handoffs", handoff.id), { cookie: member }), { channelId: hidden.id });

  const after = (await snapshot(member, hidden.id)).cursor;
  const live = await subscribe(member, hidden.id, after);
  t.after(live.cancel);
  assert.equal(await live.frame(), ": connected");
  const livePost = await send(owner, hidden.id, "Live before membership removal.");
  let change = await live.frame();
  while (change?.startsWith(":")) change = await live.frame();
  assert.match(change ?? "", new RegExp(`(^|\\n)id: ${livePost.sequence}($|\\n)`));

  assert.equal((await request(grant, { method: "DELETE", cookie: owner })).status, 204);
  await send(owner, hidden.id, "Created after membership removal.");
  let afterRevoke = await live.frame();
  while (afterRevoke?.startsWith(":")) afterRevoke = await live.frame();
  assert.equal(afterRevoke, undefined, "the old stream must close without replaying a private change");
  assert.equal((await request(scoped(chat, hidden.id), { cookie: member })).status, 404);
  assert.equal((await request(resolve("messages", hiddenReply.id), { cookie: member })).status, 404);
  assert.equal((await request(resolve("handoffs", handoff.id), { cookie: member })).status, 404);
  assert.ok(!(await json(directory, { cookie: member })).channels.some(({ id }) => id === hidden.id));
  await callAgent(privateAgent.token, "eldstad_read_thread", readPrivate, 401);
  assert.equal((await callAgent(workspaceAgent.token, "eldstad_read_thread", { threadRef: sharedRoot.id })).root.id, sharedRoot.id);
  assert.ok((await snapshot(owner, hidden.id)).messages.some(({ id, author }) => id === hiddenReply.id && author.id === teammate.id));
});

test("channel owners can reserve top-level posts while members can reply and react", async (t) => {
  const [owner, member] = await signInDemo();
  const details = { name: `welcome-${randomUUID().slice(0, 12)}`, description: "Introductions and announcements" };
  const { channel } = await json(directory, { method: "POST", cookie: owner, body: { ...details, visibility: "workspace" } }, 201);
  const roomPath = `${directory}/${channel.id}`;
  const update = (cookie, body) => ({ method: "PATCH", cookie, body });
  const restricted = { ...details, postingPolicy: "moderators" };

  assert.equal(channel.postingPolicy, "everyone");
  assert.equal((await snapshot(member, channel.id)).channel.canPost, true);
  const messagesPath = scoped(`${chat}/messages`, channel.id);
  const post = { method: "POST", cookie: member, body: {
    body: "A member can post before the policy changes.", threadId: null, idempotencyKey: randomUUID(),
  } };
  const { message: original } = await json(messagesPath, post);
  const before = await snapshot(member, channel.id);
  const live = await subscribe(member, channel.id, before.cursor);
  t.after(live.cancel);
  assert.equal(await live.frame(), ": connected");

  assert.equal((await request(roomPath, update(undefined, restricted))).status, 401);
  assert.equal((await request(roomPath, update(member, restricted))).status, 403);
  assert.equal((await request(roomPath, update(owner, { ...details, postingPolicy: "unknown" }))).status, 400);
  const { channel: changed } = await json(roomPath, update(owner, restricted));
  assert.equal(changed.postingPolicy, "moderators");
  assert.equal(changed.canPost, true);
  assert.match(await live.frame() ?? "", new RegExp(`(^|\\n)id: ${before.cursor + 1}($|\\n)`));

  const view = await snapshot(member, channel.id);
  assert.equal(view.channel.postingPolicy, "moderators");
  assert.equal(view.channel.canPost, false);
  const memberDirectory = (await json(directory, { cookie: member })).channels.find(({ id }) => id === channel.id);
  assert.equal(memberDirectory.postingPolicy, "moderators");
  assert.equal(memberDirectory.canPost, false);
  assert.equal((await json(messagesPath, post)).message.id, original.id);
  const blocked = await request(messagesPath, {
    method: "POST", cookie: member, body: { body: "This post is restricted.", threadId: null, idempotencyKey: randomUUID() },
  });
  assert.equal(blocked.status, 403);
  assert.deepEqual((await snapshot(member, channel.id)).messages.map(({ id }) => id), [original.id]);

  const announcement = await send(owner, channel.id, "Welcome to the workspace.");
  const reply = await send(member, channel.id, "Thanks for the welcome!", announcement.id);
  assert.equal(reply.threadId, announcement.id);
  assert.deepEqual(await json(`${roomPath}/messages/${announcement.id}/reactions`, {
    method: "POST", cookie: member, body: { emoji: "👍", reacted: true },
  }), { reactions: [{ emoji: "👍", count: 1, reacted: true }] });
  const ownerView = await snapshot(owner, channel.id);
  assert.deepEqual(ownerView.messages.find(({ id }) => id === announcement.id).reactions, [{ emoji: "👍", count: 1, reacted: false }]);
  assert.ok(ownerView.messages.some(({ id }) => id === reply.id));

  const updatedDetails = { ...details, description: "Workspace announcements" };
  assert.equal((await json(roomPath, update(owner, updatedDetails))).channel.postingPolicy, "moderators");
  assert.equal((await snapshot(member, channel.id)).channel.canPost, false);
  assert.equal((await request(roomPath, update(member, { ...updatedDetails, postingPolicy: "everyone" }))).status, 403);
  assert.equal((await json(roomPath, update(owner, { ...updatedDetails, postingPolicy: "everyone" }))).channel.postingPolicy, "everyone");
  assert.equal((await snapshot(member, channel.id)).channel.canPost, true);
  assert.equal((await send(member, channel.id, "Posting is open again.")).threadId, null);
});

test("only channel owners can rename channels, and existing links and live readers follow the change", async (t) => {
  const [owner, member] = await signInDemo();
  const memberId = (await snapshot(member)).user.id;
  const suffix = randomUUID().slice(0, 12);
  const createChannel = async (kind, visibility) => (await json(directory, {
    method: "POST", cookie: owner, body: { name: `settings-${kind}-${suffix}`, description: "Original description", visibility },
  }, 201)).channel;
  const update = (id, cookie, body) => request(`${directory}/${id}`, { method: "PATCH", cookie, body });
  const publicChannel = await createChannel("public", "workspace");
  const privateChannel = await createChannel("private", "private");
  const input = { name: `renamed-${suffix}`, description: "Updated description" };

  assert.equal(publicChannel.canManageSettings, true);
  assert.equal(privateChannel.canManageSettings, true);
  assert.equal((await snapshot(member, publicChannel.id)).channel.canManageSettings, false);
  assert.equal((await update(publicChannel.id, undefined, input)).status, 401);
  assert.equal((await update(publicChannel.id, member, input)).status, 403);
  const hidden = await update(privateChannel.id, member, input);
  const unknown = await update(randomUUID(), member, input);
  assert.equal(hidden.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await hidden.json(), await unknown.json());

  const { channel: direct } = await json(`${chat}/direct-messages`, { method: "POST", cookie: owner, body: { userId: memberId } });
  assert.equal(direct.canManageSettings, false);
  assert.equal((await update(direct.id, owner, input)).status, 403);
  assert.equal((await update(publicChannel.id, owner, { ...input, name: "has spaces" })).status, 400);
  assert.equal((await update(publicChannel.id, owner, { ...input, description: "A\0B" })).status, 400);
  assert.equal((await update(publicChannel.id, owner, { name: input.name })).status, 400);
  assert.equal((await update(publicChannel.id, owner, { ...input, visibility: "private" })).status, 400);
  assert.equal((await update(publicChannel.id, owner, { ...input, name: privateChannel.name })).status, 409);

  const root = await send(member, publicChannel.id, "This thread keeps its link after the channel is renamed.");
  const before = await snapshot(member, publicChannel.id);
  const live = await subscribe(member, publicChannel.id, before.cursor);
  t.after(live.cancel);
  assert.equal(await live.frame(), ": connected");
  const changed = await update(publicChannel.id, owner, { name: input.name.toUpperCase(), description: ` ${input.description} ` });
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).channel, { ...publicChannel, ...input });
  assert.match(await live.frame() ?? "", new RegExp(`(^|\\n)id: ${before.cursor + 1}($|\\n)`));

  const current = await snapshot(member, publicChannel.id);
  assert.equal(current.channel.name, input.name);
  assert.equal(current.channel.description, input.description);
  assert.equal(current.channel.visibility, "workspace");
  assert.equal(current.cursor, before.cursor + 1);
  assert.deepEqual(current.messages, before.messages);
  assert.deepEqual(await json(resolve("threads", root.id), { cookie: member }), { channelId: publicChannel.id });
  assert.equal((await json(directory, { cookie: member })).channels.find(({ id }) => id === publicChannel.id).name, input.name);
  assert.equal((await update(publicChannel.id, owner, input)).status, 200);
  assert.equal((await snapshot(member, publicChannel.id)).cursor, current.cursor);

  const openPrivate = `${roster(privateChannel.id)}/${memberId}`;
  const other = await createChannel("other", "workspace");
  const collision = { name: `concurrent-${suffix}`, description: "" };
  const attempts = await Promise.all([update(privateChannel.id, owner, collision), update(other.id, owner, collision)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
  assert.equal((await update(privateChannel.id, owner, { name: privateChannel.name, description: "" })).status, 200);
  assert.equal((await snapshot(owner, privateChannel.id)).channel.visibility, "private");
  assert.equal((await request(scoped(chat, privateChannel.id), { cookie: member })).status, 404);
  assert.equal((await request(openPrivate, { method: "PUT", cookie: owner })).status, 204);
  assert.equal((await update(privateChannel.id, member, input)).status, 403);
  assert.equal((await snapshot(member, privateChannel.id)).channel.description, "");
});
