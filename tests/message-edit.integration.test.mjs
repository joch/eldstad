import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channelPath = (id) => chat + "/channels/" + id;
const scoped = (url, id) => url + "?channelId=" + id;
const snapshot = (cookie, id) => json(scoped(chat, id), { cookie });
const send = (cookie, id, body) => json(scoped(chat + "/messages", id), { cookie, method: "POST", body });
const change = (cookie, channelId, messageId, body, expectedVersion, status) => json(
  channelPath(channelId) + "/messages/" + messageId,
  { cookie, method: "PATCH", body: { body, expectedVersion } }, status,
);

async function channel(cookie, visibility) {
  const { channel } = await json(chat + "/channels", {
    cookie, method: "POST", body: { name: "edit-" + randomUUID().slice(0, 10), visibility },
  }, 201);
  return channel.id;
}

test("editing a reply updates other readers without changing order, read state, or send retries", async () => {
  const [owner, member] = await signInDemo();
  const id = await channel(owner, "workspace");
  const { message: root } = await send(owner, id, {
    body: "Code review", threadId: null, idempotencyKey: randomUUID(),
  });
  const original = {
    body: "Run `npm test`.\n\n````sh\nnpm test\n```",
    threadId: root.id,
    idempotencyKey: randomUUID(),
  };
  const { message: reply } = await send(member, id, original);
  assert.equal(reply.editedAt, undefined);
  assert.equal(reply.editVersion ?? 0, 0);
  await change(owner, id, reply.id, "A different author's reply", 0, 404);
  await change(member, id, reply.id, "   ", 0, 400);
  await json(scoped(chat + "/read", id), { cookie: owner, method: "POST", body: { threadId: root.id, through: reply.sequence } });
  const before = await snapshot(owner, id);
  const eventStream = await request(scoped(chat + "/events", id) + "&after=" + before.cursor, { cookie: owner });
  assert.equal(eventStream.status, 200);
  const reader = eventStream.body.pipeThrough(new TextDecoderStream()).getReader();
  const body = "Run `npm test`.\n\n```sh\nnpm test\n```";
  let edited;
  let after;
  try {
    ({ message: edited } = await change(member, id, reply.id, body, 0));
    after = await snapshot(owner, id);
    let frames = "";
    while (!frames.includes("event: change") && !frames.includes("event: reset")) {
      const { value, done } = await reader.read();
      if (done) break;
      frames += value;
    }
    assert.match(frames, new RegExp("id: " + after.cursor + "\\b"));
  } finally {
    await reader.cancel();
  }
  assert.equal(edited.body, body);
  assert.equal(edited.editVersion, 1);
  assert.ok(Date.parse(edited.editedAt) >= Date.parse(reply.createdAt));
  for (const key of ["id", "threadId", "sequence", "createdAt"]) assert.equal(edited[key], reply[key]);
  assert.equal(after.readPositions[root.id], reply.sequence);
  const { clientSendId, ...publicEdit } = edited;
  assert.equal(clientSendId, original.idempotencyKey);
  assert.deepEqual(after.messages.find(({ id }) => id === reply.id), publicEdit);

  assert.deepEqual((await change(member, id, reply.id, body, 0)).message, edited, "replaying a successful edit is harmless");
  assert.deepEqual((await change(member, id, reply.id, body, 1)).message, edited, "no-op does not change the edit marker");
  await change(member, id, reply.id, "Overwrite a newer edit", 0, 409);
  assert.equal((await snapshot(owner, id)).cursor, after.cursor, "retries, no-ops, and conflicts do not emit a new event");

  const { message: duplicate } = await send(member, id, original);
  assert.deepEqual(duplicate, edited);
  await json(scoped(chat + "/messages", id), {
    cookie: member, method: "POST", body: { ...original, body: "A different original body" },
  }, 409);
  assert.equal((await snapshot(owner, id)).messages.filter(({ id }) => id === reply.id).length, 1);
  const next = (await change(member, id, reply.id, "The tests pass.", 1)).message;
  assert.equal(next.editVersion, 2);
});

test("editing a file caption keeps the attachment and requires current private-channel access", async () => {
  const [owner, member] = await signInDemo();
  const id = await channel(owner, "private");
  const { user } = await json(chat, { cookie: member });
  const grant = channelPath(id) + "/members/" + user.id;
  assert.equal((await request(grant, { cookie: owner, method: "PUT" })).status, 204);

  const fileId = randomUUID();
  const attachmentPath = channelPath(id) + "/attachments/" + fileId;
  const { attachment } = await json(attachmentPath, {
    cookie: member, method: "PUT", body: Buffer.from("A file kept through editing"), type: "application/octet-stream",
    headers: { "X-Eldstad-Filename": "notes.txt" },
  });
  const original = { body: "", threadId: null, idempotencyKey: randomUUID(), attachmentIds: [fileId] };
  const { message } = await send(member, id, original);
  const { message: captioned } = await change(member, id, message.id, "Notes from the check", 0);
  assert.deepEqual(captioned.attachments, [attachment]);
  assert.equal(captioned.body, "Notes from the check");
  const { message: cleared } = await change(member, id, message.id, "", 1);
  assert.equal(cleared.body, "");
  assert.deepEqual(cleared.attachments, [attachment]);
  assert.deepEqual((await send(member, id, original)).message, cleared);
  const download = await request(attachmentPath, { cookie: owner });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "A file kept through editing");

  assert.equal((await request(grant, { cookie: owner, method: "DELETE" })).status, 204);
  await change(member, id, message.id, "An edit after revocation", 2, 404);
  assert.equal((await snapshot(owner, id)).messages.find(({ id }) => id === message.id).editVersion, 2);
});
