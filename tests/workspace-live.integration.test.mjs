import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { activity, json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const live = `${chat}/live`;
const inChannel = (path, channelId) => `${path}?channelId=${channelId}`;

async function createRoom(cookie, visibility = "workspace") {
  const { channel } = await json(`${chat}/channels`, {
    method: "POST", cookie, body: { name: `workspace-live-${randomUUID().slice(0, 8)}`, visibility },
  }, 201);
  return channel;
}

async function send(cookie, channelId, body, references = []) {
  const { message } = await json(inChannel(`${chat}/messages`, channelId), {
    method: "POST", cookie, body: { idempotencyKey: randomUUID(), body, references, threadId: null },
  });
  return message;
}

function readRoom(cookie, channelId, through) {
  return json(inChannel(`${chat}/read`, channelId), {
    method: "POST", cookie, body: { threadId: null, through },
  });
}

async function directoryRoom(cookie, channelId) {
  const { rooms } = await json(`${chat}/channels/state`, { cookie });
  return rooms.find(({ id }) => id === channelId);
}

async function subscribe(t, cookie, channelId, after, lastEventId) {
  const path = channelId ? `${inChannel(live, channelId)}&after=${after}` : live;
  const response = await request(path, { cookie, ...(lastEventId && { headers: { "Last-Event-ID": lastEventId } }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const cancel = () => reader.cancel().catch(() => {});
  t.after(cancel);
  let buffered = "";

  async function next() {
    while (true) {
      const boundary = buffered.indexOf("\n\n");
      if (boundary === -1) {
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffered += value;
        continue;
      }
      const frame = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      const fields = frame.split("\n");
      const event = fields.find((line) => line.startsWith("event: "));
      if (event) return {
        event: event.slice(7),
        id: fields.find((line) => line.startsWith("id: "))?.slice(4),
        data: JSON.parse(fields.find((line) => line.startsWith("data: ")).slice(6)),
      };
    }
  }

  async function until(matches) {
    while (true) {
      const frame = await next();
      assert.ok(frame, "the live stream closed before the expected event");
      if (matches(frame)) return frame;
    }
  }

  assert.deepEqual(await next(), { event: "workspace-ready", id: undefined, data: {} });
  if (channelId) assert.deepEqual(await next(), { event: "ready", id: undefined, data: { typing: true } });
  return { cancel, next, until };
}

async function waitForBadge(stream, channelId, unread, { activity, excludedChannelId } = {}) {
  let badge;
  let activityChanged = false;
  await stream.until((frame) => {
    assert.ok(!["delta", "change"].includes(frame.event), "a closed room must not send a timeline event");
    if (frame.event !== "workspace") return false;
    assert.equal(frame.id, undefined, "workspace updates must not advance the selected room cursor");
    assert.ok(!frame.data.rooms?.some(({ id }) => id === excludedChannelId), "the stream exposed an inaccessible room");
    const room = frame.data.rooms?.find(({ id }) => id === channelId);
    if (room?.unread === unread) badge = room;
    activityChanged ||= frame.data.activity === true;
    return badge && (!activity || activityChanged);
  });
  return badge;
}

test("workspace updates deliver closed-room badges, Activity, and read receipts across tabs", async (t) => {
  const [owner, member] = await signInDemo();
  const selected = await createRoom(owner);
  const closed = await createRoom(owner);
  const { user, cursor } = await json(inChannel(chat, selected.id), { cookie: member });
  const [account, combined] = await Promise.all([
    subscribe(t, member), subscribe(t, member, selected.id, cursor),
  ]);
  assert.equal((await directoryRoom(member, closed.id)).unread, false);

  const mention = `@${user.name}`;
  const posted = await send(owner, closed.id, `${mention} closed-room update`, [
    { kind: "user", id: user.id, start: 0, end: mention.length },
  ]);
  const [accountBadge, combinedBadge] = await Promise.all([
    waitForBadge(account, closed.id, true, { activity: true }),
    waitForBadge(combined, closed.id, true, { activity: true }),
  ]);
  assert.deepEqual(accountBadge, combinedBadge);
  assert.equal((await activity(member)).mentions.find(({ messageId }) => messageId === posted.id)?.unread, true);

  await readRoom(member, closed.id, posted.sequence);
  const badges = await Promise.all([
    waitForBadge(account, closed.id, false, { activity: true }),
    waitForBadge(combined, closed.id, false, { activity: true }),
  ]);
  for (const badge of badges) assert.ok(badge.cursor > accountBadge.cursor);
  assert.equal((await directoryRoom(member, closed.id)).unread, false);
  assert.equal((await activity(member)).mentions.find(({ messageId }) => messageId === posted.id)?.unread, false);

  const inRoom = await send(owner, selected.id, "The currently selected room still receives timeline deltas.");
  const delta = await combined.until(({ event, data }) => event === "delta" && data.created.includes(inRoom.id));
  assert.equal(delta.id, String(delta.data.cursor));
  assert.ok(delta.data.messages.some(({ id }) => id === inRoom.id));

  await combined.cancel();
  const offline = await send(owner, selected.id, "A selected-room update while the stream is disconnected.");
  const reconnected = await subscribe(t, member, selected.id, cursor, delta.id);
  const replay = await reconnected.until(({ event }) => event === "delta");
  assert.deepEqual(replay.data.created, [offline.id]);
  assert.ok(Number(replay.id) > Number(delta.id));
});

test("workspace push follows private room access and reconnects with a fresh snapshot", async (t) => {
  const [owner, member] = await signInDemo();
  const { user } = await json(chat, { cookie: member });
  const privateRoom = await createRoom(owner, "private");
  const publicRoom = await createRoom(owner);
  const privateLive = inChannel(live, privateRoom.id);
  const membership = `${chat}/channels/${privateRoom.id}/members/${user.id}`;
  const stream = await subscribe(t, member);
  assert.equal((await request(live)).status, 401);
  assert.equal((await request(privateLive, { cookie: member })).status, 404);

  await send(owner, privateRoom.id, "A private update before access is granted.");
  await send(owner, publicRoom.id, "A visible update proves the stream is receiving notifications.");
  await waitForBadge(stream, publicRoom.id, true, { excludedChannelId: privateRoom.id });
  assert.equal(await directoryRoom(member, privateRoom.id), undefined);

  assert.equal((await request(membership, { method: "PUT", cookie: owner })).status, 204);
  await stream.until(({ event, data }) => event === "workspace" && data.directory === "full");
  assert.equal((await directoryRoom(member, privateRoom.id)).id, privateRoom.id);
  const { cursor } = await json(inChannel(chat, privateRoom.id), { cookie: member });
  const combined = await subscribe(t, member, privateRoom.id, cursor);
  await send(owner, privateRoom.id, "A live private update for a current member.");
  await waitForBadge(stream, privateRoom.id, true);

  assert.equal((await request(membership, { method: "DELETE", cookie: owner })).status, 204);
  await stream.until(({ event, data }) => event === "workspace" && data.directory === "full");
  while (await combined.next()) { /* Drain frames already sent before access was revoked. */ }
  assert.equal(await directoryRoom(member, privateRoom.id), undefined);

  await send(owner, privateRoom.id, "A private update after access is revoked.");
  const visible = await send(owner, publicRoom.id, "The account stream stays open after revocation.");
  await waitForBadge(stream, publicRoom.id, true, { excludedChannelId: privateRoom.id });
  await readRoom(member, publicRoom.id, visible.sequence);
  await waitForBadge(stream, publicRoom.id, false);
  await stream.cancel();

  await send(owner, publicRoom.id, "This arrives while the account stream is closed.");
  await subscribe(t, member);
  assert.equal((await directoryRoom(member, publicRoom.id)).unread, true);
  assert.equal(await directoryRoom(member, privateRoom.id), undefined);
});

test("direct-message previews and cross-tab receipts invalidate the directory state", async (t) => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/session", { cookie: member });
  const { channel } = await json(`${chat}/direct-messages`, { method: "POST", cookie: owner, body: { userId: user.id } });
  const stream = await subscribe(t, member);
  const body = "A direct message with a new sidebar preview.";
  const message = await send(owner, channel.id, body);
  await stream.until(({ event, data }) => event === "workspace" && Boolean(data.directory));
  const direct = async () => (await json(`${chat}/channels/state`, { cookie: member }))
    .directMessages.find(({ id }) => id === channel.id).direct;
  assert.equal((await direct()).latestMessage.body, body);
  assert.equal((await direct()).unread, true);

  await readRoom(member, channel.id, message.sequence);
  await stream.until(({ event, data }) => event === "workspace" && data.directory === "state");
  assert.equal((await direct()).unread, false);
});

test("typing is authorized, delivered separately from messages, and not replayed", async (t) => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/session", { cookie: owner });
  const room = await createRoom(owner);
  const otherRoom = await createRoom(owner);
  const privateRoom = await createRoom(owner, "private");
  const thread = await send(owner, room.id, "A thread where someone will reply.");
  const { cursor } = await json(inChannel(chat, room.id), { cookie: member });
  const { cursor: otherCursor } = await json(inChannel(chat, otherRoom.id), { cookie: member });
  const sourceId = randomUUID();
  const typing = (cookie, channelId, threadId, active) => request(`${chat}/typing`, {
    method: "POST", cookie, body: { channelId, threadId, active, sourceId },
  });
  assert.equal((await typing(undefined, room.id, thread.id, true)).status, 401);
  assert.equal((await typing(member, privateRoom.id, null, true)).status, 404);
  assert.equal((await typing(owner, otherRoom.id, thread.id, true)).status, 404);

  const [selected, other, account] = await Promise.all([
    subscribe(t, member, room.id, cursor), subscribe(t, member, otherRoom.id, otherCursor), subscribe(t, member),
  ]);
  assert.equal((await typing(owner, room.id, thread.id, true)).status, 204);
  const started = await selected.until(({ event }) => event === "typing");
  assert.equal(started.id, undefined);
  assert.deepEqual(started.data, {
    channelId: room.id, threadId: thread.id, actor: { id: user.id, name: user.name, kind: "person" },
    active: true, ttlMs: 6_000,
  });
  assert.equal((await typing(owner, room.id, thread.id, false)).status, 204);
  assert.equal((await selected.until(({ event }) => event === "typing")).data.active, false);
  assert.equal((await typing(owner, room.id, thread.id, true)).status, 204);
  assert.equal((await selected.until(({ event }) => event === "typing")).data.active, true);

  const sentinel = await send(owner, otherRoom.id, "The other room still delivers messages.");
  await other.until(({ event, data }) => {
    assert.notEqual(event, "typing");
    return event === "delta" && data.created.includes(sentinel.id);
  });
  await account.until(({ event, data }) => {
    assert.notEqual(event, "typing");
    return event === "workspace" && data.rooms?.some(({ id }) => id === otherRoom.id);
  });

  const reply = await send(owner, room.id, "A durable message after transient events.");
  const delta = await selected.until(({ event, data }) => event === "delta" && data.created.includes(reply.id));
  assert.equal(delta.id, String(delta.data.cursor));
  await selected.cancel();
  const reconnected = await subscribe(t, member, room.id, cursor, delta.id);
  const after = await send(owner, room.id, "A message after reconnecting.");
  await reconnected.until(({ event, data }) => {
    assert.notEqual(event, "typing");
    return event === "delta" && data.created.includes(after.id);
  });
});

test("sign-out closes an account-only workspace stream", async (t) => {
  const signedIn = await request("/api/auth/sign-in/email", {
    method: "POST", body: { email: "nora@example.test", password: "eldstad-demo-password" },
  });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  await signedIn.body.cancel();
  const stream = await subscribe(t, cookie);
  assert.equal((await request("/api/auth/sign-out", { method: "POST", cookie })).status, 200);
  assert.equal(await stream.next(), undefined);
  assert.equal((await request(live, { cookie })).status, 401);
});
