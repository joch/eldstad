import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const chat = "/api/chat";
const channelPath = (channelId) => `${chat}/channels/${channelId}`;

async function createForum(owner) {
  const { channel } = await json(`${chat}/channels`, {
    method: "POST", cookie: owner,
    body: { name: `forum-${randomUUID().slice(0, 12)}`, visibility: "private", kind: "forum" },
  }, 201);
  return channel;
}

const send = (cookie, channelId, fields, status = 200) => json(`${chat}/messages?channelId=${channelId}`, {
  method: "POST", cookie, body: { idempotencyKey: randomUUID(), threadId: null, ...fields },
}, status);
const react = (cookie, channelId, messageId, reacted = true) => json(`${channelPath(channelId)}/messages/${messageId}/reactions`, {
  method: "POST", cookie, body: { emoji: "👍", reacted },
});

test("forum posts reuse threads and filter by reactions on the opening message", async () => {
  const [owner, member] = await signInDemo();
  const { user, channel: chatChannel } = await json(chat, { cookie: member });
  const channel = await createForum(owner);
  assert.equal(chatChannel.kind, "chat");
  assert.equal(channel.kind, "forum");

  const postsPath = `${channelPath(channel.id)}/forum-posts`;
  const filterPath = `${postsPath}?${new URLSearchParams({ reaction: "👍" })}`;
  const markRead = (threadId, through) => json(`${chat}/read?channelId=${channel.id}`, {
    method: "POST", cookie: member, body: { threadId, through },
  });

  assert.equal((await request(postsPath, { cookie: member })).status, 404);
  assert.deepEqual((await json(postsPath, { cookie: owner })).posts, []);
  await send(owner, channel.id, { body: "A forum post needs a title" }, 400);
  await send(owner, channel.id, { body: "A forum post needs a title", title: "  " }, 400);
  await send(owner, channel.id, { body: "A forum title is one line", title: "First\nSecond" }, 400);
  await send(owner, chatChannel.id, { body: "A regular chat message", title: "A title" }, 400);

  const opening = { title: "Desktop notifications", body: "Add per-device controls.", idempotencyKey: randomUUID() };
  const { message: first } = await send(owner, channel.id, opening);
  assert.equal(first.title, opening.title);
  assert.equal((await send(owner, channel.id, opening)).message.id, first.id);
  await send(owner, channel.id, { ...opening, title: "Changed title" }, 409);
  const threadLink = `${chat}/resolve/threads/${first.id}`;
  assert.deepEqual(await json(threadLink, { cookie: owner }), { channelId: channel.id });
  assert.equal((await request(threadLink, { cookie: member })).status, 404);

  const grant = `${channelPath(channel.id)}/members/${user.id}`;
  assert.equal((await request(grant, { cookie: owner, method: "PUT" })).status, 204);
  assert.equal((await json(`${chat}?channelId=${channel.id}`, { cookie: member })).channel.kind, "forum");
  assert.deepEqual(await json(threadLink, { cookie: member }), { channelId: channel.id });
  const { thread } = await json(`${chat}/history?${new URLSearchParams({ channelId: channel.id, targetKind: "messages", targetId: first.id })}`, { cookie: member });
  assert.equal(thread.root.title, opening.title);
  const { message: second } = await send(member, channel.id, { title: "Mobile sidebar", body: "Keep the sidebar state." });
  const { posts: newPosts } = await json(postsPath, { cookie: member });
  assert.deepEqual(newPosts.map(({ message }) => message.id), [second.id, first.id]);
  assert.equal(newPosts[0].replyCount, 0);
  assert.equal(newPosts[0].lastActivityAt, second.createdAt);
  assert.deepEqual(newPosts.map(({ unread }) => unread), [false, true]);
  await markRead(null, first.sequence);

  await send(member, channel.id, { threadId: first.id, body: "Replies use the existing composer", title: "A title" }, 400);
  const { message: secondReply } = await send(owner, channel.id, { threadId: second.id, body: "I can reproduce it." });
  const { message: firstReply } = await send(member, channel.id, { threadId: first.id, body: "This would help me too." });
  await react(owner, channel.id, secondReply.id);
  await react(owner, channel.id, first.id);

  const { posts } = await json(postsPath, { cookie: member });
  assert.deepEqual(posts.map((post) => ({
    id: post.message.id, title: post.title, replyCount: post.replyCount, lastActivityAt: post.lastActivityAt,
  })), [
    { id: first.id, title: first.title, replyCount: 1, lastActivityAt: firstReply.createdAt },
    { id: second.id, title: second.title, replyCount: 1, lastActivityAt: secondReply.createdAt },
  ]);
  assert.deepEqual(posts.map(({ unread }) => unread), [false, true]);
  await markRead(second.id, secondReply.sequence);
  assert.deepEqual((await json(postsPath, { cookie: member })).posts.map(({ unread }) => unread), [false, false]);
  const matching = async () => (await json(filterPath, { cookie: member })).posts;
  const filtered = await matching();
  assert.deepEqual(filtered.map(({ message }) => message.id), [first.id]);
  assert.deepEqual(filtered[0].message.reactions, [{ emoji: "👍", count: 1, reacted: false }]);
  await react(member, channel.id, first.id);
  await react(owner, channel.id, first.id, false);
  assert.deepEqual((await matching()).map(({ message }) => message.id), [first.id]);
  await react(member, channel.id, first.id, false);
  assert.deepEqual(await matching(), []);

  assert.equal((await request(grant, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await request(filterPath, { cookie: member })).status, 404);
  assert.equal((await request(threadLink, { cookie: member })).status, 404);

  await json(`${channelPath(channel.id)}/archive`, { method: "PATCH", cookie: owner, body: { archived: true } });
  assert.equal((await json(postsPath, { cookie: owner })).posts.length, 2);
  await send(owner, channel.id, { title: "Archived forum", body: "This should be rejected." }, 409);
});

test("forum reaction filters apply before pagination", async () => {
  const [owner] = await signInDemo();
  const { id } = await createForum(owner);
  const postsPath = `${channelPath(id)}/forum-posts`;
  const { message: oldest } = await send(owner, id, { title: "First request", body: "This has a reaction." });
  await react(owner, id, oldest.id);

  for (let post = 1; post <= 30; post += 1) {
    await send(owner, id, { title: `Newer request ${post}`, body: "This has no reaction." });
  }

  const firstPage = await json(postsPath, { cookie: owner });
  assert.equal(firstPage.posts.length, 30);
  assert.ok(firstPage.nextCursor);
  assert.ok(firstPage.posts.every(({ message }) => message.id !== oldest.id));

  const lastPage = await json(`${postsPath}?${new URLSearchParams({ before: firstPage.nextCursor })}`, { cookie: owner });
  assert.deepEqual(lastPage.posts.map(({ message }) => message.id), [oldest.id]);
  assert.equal(lastPage.nextCursor, undefined);

  const filtered = await json(`${postsPath}?${new URLSearchParams({ reaction: "👍" })}`, { cookie: owner });
  assert.deepEqual(filtered.posts.map(({ message }) => message.id), [oldest.id]);
  assert.equal(filtered.nextCursor, undefined);
});
