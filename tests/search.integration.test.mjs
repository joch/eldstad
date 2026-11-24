import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channelPath = (id) => chat + "/channels/" + id;

function searchUrl(query, channelId) {
  const params = new URLSearchParams({ q: query });
  if (channelId) params.set("channelId", channelId);
  return chat + "/search?" + params;
}

function search(cookie, query, channelId) {
  return json(searchUrl(query, channelId), { cookie });
}

function term(prefix) {
  return prefix + randomUUID().split("-")[0];
}

async function createChannel(cookie, visibility) {
  const { channel } = await json(chat + "/channels", {
    cookie, method: "POST", body: { name: term("search-"), visibility },
  }, 201);
  return channel;
}

async function send(cookie, channelId, body, { threadId = null, attachmentIds } = {}) {
  const response = await json(chat + "/messages?channelId=" + channelId, {
    cookie, method: "POST", body: { body, threadId, attachmentIds, idempotencyKey: randomUUID() },
  });
  return response.message;
}

test("message search requires a session and validates the query and scope", async () => {
  assert.equal((await request(searchUrl("release"))).status, 401);
  const [cookie] = await signInDemo();
  for (const value of ["", "    ", "a", "a".repeat(201), "bad\u0000query"]) {
    assert.equal((await request(searchUrl(value), { cookie })).status, 400);
  }
  assert.equal((await request(searchUrl("release", "invalid"), { cookie })).status, 400);
  const empty = await request(searchUrl(term("nothing")), { cookie });
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get("cache-control"), "no-store");
  assert.deepEqual(await empty.json(), { results: [], hasMore: false });
});

test("search finds channel messages and thread replies using their latest text", async () => {
  const [owner, member] = await signInDemo();
  const firstChannel = await createChannel(owner, "workspace");
  const secondChannel = await createChannel(owner, "workspace");
  const original = term("deploy");
  const updated = term("patched");
  const root = await send(owner, firstChannel.id, `Deploy checklist for ${original}`);
  const reply = await send(member, firstChannel.id, `${"Earlier context. ".repeat(55)} The ${original} check passed.`, { threadId: root.id });
  const elsewhere = await send(owner, secondChannel.id, `Release notes for ${original}`);

  const all = await search(member, "  " + original.toUpperCase() + "  ");
  assert.equal(all.hasMore, false);
  assert.deepEqual(new Set(all.results.map(({ messageId }) => messageId)), new Set([root.id, reply.id, elsewhere.id]));
  const hit = all.results.find(({ messageId }) => messageId === reply.id);
  assert.equal(hit.channelId, firstChannel.id);
  assert.equal(hit.channelName, firstChannel.name);
  assert.equal(hit.authorName, reply.author.name);
  assert.equal(hit.threadId, root.id);
  assert.equal(hit.createdAt, reply.createdAt);
  assert.match(hit.snippet, new RegExp(original, "i"));
  assert.ok(hit.snippet.length < reply.body.length, "the excerpt should stay short even when the match is late");
  const scoped = await search(member, original, firstChannel.id);
  assert.deepEqual(new Set(scoped.results.map(({ messageId }) => messageId)), new Set([root.id, reply.id]));
  assert.equal((await json(chat + "/resolve/messages/" + hit.messageId, { cookie: member })).channelId, firstChannel.id);

  const { message: edited } = await json(channelPath(firstChannel.id) + "/messages/" + reply.id, {
    cookie: member, method: "PATCH", body: { body: `Now ready: ${updated}.`, expectedVersion: 0 },
  });
  assert.deepEqual((await search(owner, original, firstChannel.id)).results.map(({ messageId }) => messageId), [root.id]);
  const refreshed = (await search(owner, updated)).results;
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].messageId, reply.id);
  assert.equal(refreshed[0].editedAt, edited.editedAt);
  assert.match(refreshed[0].snippet, new RegExp(updated));
});

test("private channel results and filenames follow live access and publication", async () => {
  const [owner, member] = await signInDemo();
  const privateChannel = await createChannel(owner, "private");
  const { user } = await json(chat, { cookie: member });
  const grant = channelPath(privateChannel.id) + "/members/" + user.id;
  const fileTerm = term("runbook");
  const name = fileTerm + ".txt";
  const fileId = randomUUID();
  const needle = term("handoff");
  await json(channelPath(privateChannel.id) + "/attachments/" + fileId, {
    cookie: owner, method: "PUT", type: "application/octet-stream", body: Buffer.from("Example checklist"),
    headers: { "X-Eldstad-Filename": name },
  });
  assert.deepEqual(await search(owner, fileTerm), { results: [], hasMore: false });
  const posted = await send(owner, privateChannel.id, `Private ${needle} checklist`, { attachmentIds: [fileId] });
  assert.deepEqual((await search(owner, fileTerm)).results[0].matchedFilenames, [name]);
  for (const term of [needle, fileTerm]) {
    const beforeGrant = { results: [], hasMore: false };
    assert.deepEqual(await search(member, term), beforeGrant);
    assert.deepEqual(await search(member, term, privateChannel.id), beforeGrant);
  }

  assert.equal((await request(grant, { cookie: owner, method: "PUT" })).status, 204);
  const withAccess = await search(member, fileTerm);
  assert.equal(withAccess.results.length, 1);
  assert.equal(withAccess.results[0].messageId, posted.id);
  assert.deepEqual(withAccess.results[0].matchedFilenames, [name]);
  assert.equal((await search(member, needle, privateChannel.id)).results[0].messageId, posted.id);

  assert.equal((await request(grant, { cookie: owner, method: "DELETE" })).status, 204);
  assert.deepEqual(await search(member, needle), { results: [], hasMore: false });
  assert.deepEqual(await search(member, fileTerm, privateChannel.id), { results: [], hasMore: false });
  assert.equal((await request(chat + "/resolve/messages/" + posted.id, { cookie: member })).status, 404);
  assert.equal((await search(owner, fileTerm)).results[0].messageId, posted.id);
});

test("search bounds the results and reports additional authorized matches", async () => {
  const [owner] = await signInDemo();
  const channel = await createChannel(owner, "workspace");
  const query = term("matching");
  for (let count = 1; count <= 31; count += 1) {
    await send(owner, channel.id, `Finding ${query} entry ${count}`);
  }
  const first = await search(owner, query, channel.id);
  assert.equal(first.results.length, 30);
  assert.equal(new Set(first.results.map(({ messageId }) => messageId)).size, 30);
  assert.equal(first.hasMore, true);
  assert.deepEqual(await search(owner, query, channel.id), first, "the bounded result set has stable ordering");
});
