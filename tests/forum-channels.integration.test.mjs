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
const pin = (cookie, channelId, messageId, pinned = true) => request(`${channelPath(channelId)}/messages/${messageId}/pin`, {
  method: "PUT", cookie, body: { pinned },
});
const forumPostsPath = (channelId) => `${channelPath(channelId)}/forum-posts`;
const forumTagsPath = (channelId) => `${channelPath(channelId)}/forum-tags`;
const forumPosts = (cookie, channelId, filters = {}) =>
  json(`${forumPostsPath(channelId)}?${new URLSearchParams(filters)}`, { cookie });
const createTag = (cookie, channelId, name) =>
  json(forumTagsPath(channelId), { method: "POST", cookie, body: { name } }, 201);
const editForumPost = (cookie, channelId, postId, body, status = 200) =>
  json(`${forumPostsPath(channelId)}/${postId}`, { method: "PATCH", cookie, body }, status);
const postIds = ({ posts }) => posts.map(({ message }) => message.id);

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

test("forum title search matches literal title text in any case across the whole forum", async () => {
  const [owner, outsider] = await signInDemo();
  const { id } = await createForum(owner);
  const { message: match } = await send(owner, id, { title: "Wi-Fi: 25%_faster", body: "A short benchmark." });
  await send(owner, id, { title: "Wi-Fi: 25xxfaster", body: "An unrelated benchmark." });
  await send(owner, id, { title: "Battery life", body: "This opening body mentions 25%_faster." });
  for (let post = 1; post <= 29; post += 1) {
    await send(owner, id, { title: `Newer request ${post}`, body: "Unrelated opening message." });
  }

  const page = await forumPosts(owner, id);
  assert.ok(page.nextCursor);
  assert.ok(!postIds(page).includes(match.id));
  assert.deepEqual(postIds(await forumPosts(owner, id, { q: "WI-fI: 25%_FASTER" })), [match.id]);
  assert.deepEqual(postIds(await forumPosts(owner, id, { q: "%_fas" })), [match.id]);
  const privateSearch = `${forumPostsPath(id)}?${new URLSearchParams({ q: "%_fas" })}`;
  assert.equal((await request(privateSearch, { cookie: outsider })).status, 404);
});

test("forum tags are channel-scoped, editable, and combine with title and reaction filters", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json(chat, { cookie: member });
  const { id, canManageForum } = await createForum(owner);
  assert.equal(canManageForum, true);
  const tagsPath = forumTagsPath(id);
  assert.equal((await request(tagsPath, { cookie: member })).status, 404);
  assert.equal((await request(`${channelPath(id)}/members/${user.id}`, { method: "PUT", cookie: owner })).status, 204);
  assert.equal(Boolean((await json(`${chat}?channelId=${id}`, { cookie: member })).channel.canManageForum), false);
  assert.equal((await request(tagsPath, { method: "POST", cookie: member, body: { name: "Member tag" } })).status, 403);

  const { tag: alerts } = await createTag(owner, id, "Alerts");
  const { tag: mobile } = await createTag(owner, id, "Mobile");
  assert.equal((await request(tagsPath, { method: "POST", cookie: owner, body: { name: "alerts" } })).status, 409);
  assert.deepEqual((await json(tagsPath, { cookie: member })).tags, [alerts, mobile]);
  const otherForum = await createForum(owner);
  const { tag: foreign } = await createTag(owner, otherForum.id, "Other forum");
  await send(member, id, { title: "Desktop alerts", body: "Foreign tag assignment.", tagIds: [foreign.id] }, 422);

  const opening = { title: "Desktop alerts", body: "Add per-device controls.", tagIds: [alerts.id], idempotencyKey: randomUUID() };
  const { message: matching } = await send(member, id, opening);
  assert.deepEqual(matching.forumTags, [alerts]);
  await send(member, id, { ...opening, tagIds: [mobile.id] }, 409);
  const { message: onlyTag } = await send(owner, id, { title: "Desktop alerts for sound", body: "Similar request.", tagIds: [alerts.id] });
  const { message: onlyReaction } = await send(owner, id, { title: "Desktop alerts for status", body: "Another request.", tagIds: [mobile.id] });
  const { message: noTitleMatch } = await send(owner, id, { title: "Mail badges", body: "An unrelated request.", tagIds: [alerts.id] });
  await react(owner, id, matching.id);
  await react(owner, id, onlyReaction.id);
  await react(owner, id, noTitleMatch.id);

  const filters = { q: "desktop ALERTS", tagId: alerts.id, reaction: "👍" };
  assert.deepEqual(postIds(await forumPosts(member, id, filters)), [matching.id]);
  assert.deepEqual(postIds(await forumPosts(member, id, { q: filters.q, tagId: alerts.id })), [onlyTag.id, matching.id]);
  await editForumPost(member, id, onlyTag.id, { tagIds: [mobile.id] }, 403);
  await editForumPost(member, id, matching.id, { tagIds: [foreign.id] }, 422);
  await editForumPost(member, id, matching.id, { tagIds: [alerts.id, mobile.id] });
  assert.equal((await send(member, id, opening)).message.id, matching.id, "retry compares tags from the original send");

  const { tag: renamed } = await json(`${tagsPath}/${alerts.id}`, { method: "PATCH", cookie: owner, body: { name: "Notifications" } });
  assert.deepEqual(renamed, { ...alerts, name: "Notifications" });
  const { posts: [filtered] } = await forumPosts(member, id, filters);
  assert.equal(filtered.message.id, matching.id);
  assert.deepEqual(new Set(filtered.message.forumTags), new Set([mobile, renamed]));
  assert.equal((await request(`${tagsPath}/${alerts.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.deepEqual((await json(tagsPath, { cookie: member })).tags, [mobile]);
  const { root } = await json(`${chat}/thread?${new URLSearchParams({ channelId: id, threadId: matching.id })}`, { cookie: member });
  assert.deepEqual(root.forumTags, [mobile]);
});

test("forum managers close and reopen posts while preserving the conversation", async (t) => {
  const [owner, member] = await signInDemo();
  const { user } = await json(chat, { cookie: member });
  const { id } = await createForum(owner);
  const { message: root } = await send(owner, id, { title: "Resolve release follow-up", body: "Report deployment status." });
  await editForumPost(member, id, root.id, { closed: true }, 404);
  assert.equal((await request(`${channelPath(id)}/members/${user.id}`, { method: "PUT", cookie: owner })).status, 204);
  await editForumPost(member, id, root.id, { closed: true }, 403);

  const agentsPath = `${channelPath(id)}/agents`;
  const { agent, token } = await json(agentsPath, { method: "POST", cookie: owner, body: { name: "Forum release agent" } }, 201);
  t.after(async () => {
    assert.equal((await request(`${agentsPath}/${agent.id}`, { method: "DELETE", cookie: owner })).status, 204);
  });
  const agentReply = (status) => json("/api/v1/agent/tools/eldstad_reply_to_thread", {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
    body: { threadRef: root.id, body: "Agent update.", idempotencyKey: randomUUID() },
  }, status);
  const originalReply = { threadId: root.id, body: "Deployment succeeded.", idempotencyKey: randomUUID() };
  const { message: earlier } = await send(member, id, originalReply);
  const threadPath = `${chat}/history?${new URLSearchParams({ channelId: id, targetKind: "messages", targetId: root.id })}`;
  const { cursor } = await json(threadPath, { cookie: member });

  const { message: closed } = await editForumPost(owner, id, root.id, { closed: true });
  assert.equal(closed.forumClosed, true);
  assert.equal((await send(member, id, originalReply)).message.id, earlier.id, "a completed send is safe to retry after closing");
  await send(member, id, { threadId: root.id, body: "A new human reply would reopen discussion." }, 409);
  await agentReply(409);

  const { posts: [result] } = await forumPosts(member, id, { q: "release follow-up" });
  assert.equal(result.message.forumClosed, true);
  assert.equal(result.replyCount, 1);
  const { thread } = await json(threadPath, { cookie: member });
  assert.equal(thread.root.forumClosed, true);
  assert.deepEqual(thread.page.messages.map(({ id }) => id), [earlier.id]);
  const changes = await json(`${chat}/changes?${new URLSearchParams({ channelId: id, after: cursor })}`, { cookie: member });
  assert.ok(changes.cursor > cursor);
  if (!changes.reset) assert.equal(changes.messages.find(({ id }) => id === root.id)?.forumClosed, true);

  const { message: reopened } = await editForumPost(owner, id, root.id, { closed: false });
  assert.equal(Boolean(reopened.forumClosed), false);
  const { message: after } = await agentReply(200);
  const { thread: restored } = await json(threadPath, { cookie: member });
  assert.equal(Boolean(restored.root.forumClosed), false);
  assert.deepEqual(restored.page.messages.map(({ id }) => id), [earlier.id, after.id]);

  assert.equal((await request(`${channelPath(id)}/messages/${root.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.deepEqual((await forumPosts(member, id, { q: "release follow-up" })).posts, []);
  const { thread: retained } = await json(threadPath, { cookie: member });
  assert.equal(retained.root.deleted, true);
  assert.deepEqual(retained.page.messages.map(({ id }) => id), [earlier.id, after.id]);
  await send(member, id, { threadId: root.id, body: "A deleted forum post is read-only." }, 409);
});

test("forum pins stay ahead of unpinned posts across pages and respect filters", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json(chat, { cookie: member });
  const { id } = await createForum(owner);
  assert.equal((await request(`${channelPath(id)}/members/${user.id}`, { method: "PUT", cookie: owner })).status, 204);
  const { tag } = await createTag(owner, id, "Navigation");

  const { message: oldestPin } = await send(owner, id, { title: "Navigation shortcuts", body: "Original pinned request.", tagIds: [tag.id] });
  const { message: bumpedPin } = await send(owner, id, { title: "Notification controls", body: "Another pinned request." });
  const otherPins = [];
  for (let post = 1; post <= 29; post += 1) {
    const { message } = await send(owner, id, { title: `Reference post ${post}`, body: "A pinned reference." });
    otherPins.push(message.id);
  }
  const { message: olderPost } = await send(owner, id, { title: "Navigation gestures", body: "A request with a pinned reply.", tagIds: [tag.id] });
  const { message: newerPost } = await send(owner, id, { title: "Navigation history", body: "A recent request.", tagIds: [tag.id] });
  const { message: pinnedReply } = await send(member, id, { threadId: olderPost.id, body: "A helpful reply." });
  await send(member, id, { threadId: newerPost.id, body: "A more recent reply." });
  await send(member, id, { threadId: bumpedPin.id, body: "Recent activity on an older pin." });

  for (const messageId of [oldestPin.id, bumpedPin.id, ...otherPins, pinnedReply.id]) {
    assert.equal((await pin(member, id, messageId)).status, 204);
  }
  for (const messageId of [oldestPin.id, bumpedPin.id, newerPost.id]) await react(owner, id, messageId);

  const firstPage = await forumPosts(owner, id);
  assert.deepEqual(postIds(firstPage), [bumpedPin.id, ...otherPins.toReversed()]);
  assert.ok(firstPage.posts.every(({ message }) => message.pinnedAt));
  assert.ok(firstPage.nextCursor);
  const lastPage = await forumPosts(owner, id, { before: firstPage.nextCursor });
  assert.deepEqual(postIds(lastPage), [oldestPin.id, newerPost.id, olderPost.id]);
  assert.ok(lastPage.posts[0].message.pinnedAt);
  assert.equal(lastPage.posts[2].message.pinnedAt, undefined, "pinning a reply does not pin its forum post");
  assert.equal(lastPage.nextCursor, undefined);

  const filters = { q: "navigation", tagId: tag.id, reaction: "👍" };
  assert.deepEqual(postIds(await forumPosts(owner, id, filters)), [oldestPin.id, newerPost.id]);
  assert.equal((await pin(member, id, oldestPin.id, false)).status, 204);
  const unpinned = await forumPosts(owner, id, filters);
  assert.deepEqual(postIds(unpinned), [newerPost.id, oldestPin.id]);
  assert.equal(unpinned.posts[1].message.pinnedAt, undefined);
});

test("forum authors can rename posts while preserving their links and original send retries", async () => {
  const [owner, author] = await signInDemo();
  const { user } = await json(chat, { cookie: author });
  const { id } = await createForum(owner);
  assert.equal((await request(`${channelPath(id)}/members/${user.id}`, { method: "PUT", cookie: owner })).status, 204);
  const { tag } = await createTag(owner, id, "Alerts");
  const opening = { title: "Desktop alerts", body: "Set the notification level by device.", tagIds: [tag.id], idempotencyKey: randomUUID() };
  const { message: post } = await send(author, id, opening);
  const { message: reply } = await send(owner, id, { threadId: post.id, body: "A discussion worth keeping." });
  const linkPath = `${chat}/resolve/threads/${post.id}`;
  const historyPath = `${chat}/history?${new URLSearchParams({ channelId: id, targetKind: "messages", targetId: post.id })}`;
  const { cursor } = await json(historyPath, { cookie: owner });
  const rename = { title: "Per-device notifications", expectedTitle: opening.title };

  await editForumPost(owner, id, post.id, rename, 403);
  await editForumPost(author, id, post.id, { title: rename.title }, 400);
  await editForumPost(author, id, post.id, { expectedTitle: opening.title }, 400);
  for (const title of ["   ", "Separate\nlines"]) {
    await editForumPost(author, id, post.id, { ...rename, title }, 400);
  }

  const { message: renamed } = await editForumPost(author, id, post.id, rename);
  assert.equal(renamed.id, post.id);
  assert.equal(renamed.title, rename.title);
  assert.equal(renamed.body, opening.body);
  assert.equal(renamed.createdAt, post.createdAt);
  assert.deepEqual(renamed.forumTags, [tag]);

  // A retry can use the previous title, but a different edit with that title is stale.
  const retry = await editForumPost(author, id, post.id, rename);
  assert.equal(retry.message.title, rename.title);
  await editForumPost(author, id, post.id, { ...rename, title: "Stale edit" }, 409);
  assert.equal((await send(author, id, opening)).message.id, post.id);
  await send(author, id, { ...opening, title: rename.title }, 409);

  assert.deepEqual(postIds(await forumPosts(owner, id, { q: opening.title })), []);
  assert.deepEqual(postIds(await forumPosts(owner, id, { q: rename.title })), [post.id]);
  assert.deepEqual(await json(linkPath, { cookie: owner }), { channelId: id });
  const { thread } = await json(historyPath, { cookie: owner });
  assert.equal(thread.root.title, rename.title);
  assert.deepEqual(thread.root.forumTags, [tag]);
  assert.deepEqual(thread.page.messages.map(({ id }) => id), [reply.id]);
  const changes = await json(`${chat}/changes?${new URLSearchParams({ channelId: id, after: cursor })}`, { cookie: owner });
  assert.equal(changes.cursor, cursor + 1, "only the successful title change emits a new event");
  assert.equal(changes.messages.find(({ id }) => id === post.id)?.title, rename.title);
});
