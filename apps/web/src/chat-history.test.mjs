import assert from "node:assert/strict";
import test from "node:test";
import { applyChannelDelta, findHistoryTarget, localHistoryChanges, mergeHistoryPage, parseChannelDelta } from "./chat-history.ts";

const message = (id, sequence, threadId = null, fields = {}) => ({ id, sequence, threadId, body: id, ...fields });
const root = message("root", 7);
const first = message("reply", 8, root.id);
const summary = (replyCount) => ({ replyCount, unreadCount: replyCount, people: [], readThrough: 0, following: false });

const metadata = { cursor: 10, channel: { id: "channel" }, user: { id: "user" }, workspace: { id: "workspace" }, readThrough: 2 };

function history(page = { messages: [root], before: 7 }) {
  return { ...metadata, page, threads: { root: summary(1) }, thread: {
    cursor: metadata.cursor, root, page: { messages: [first] }, summary: summary(1),
  } };
}

function changes(change) {
  return { ...metadata, cursor: 15, messages: [], created: [], removed: [], threads: {}, ...change };
}

function delta(change) {
  return { from: metadata.cursor, cursor: 15, messages: [], created: [], removed: [], threads: {}, ...change };
}

test("merges exclusive history pages without duplicates and updates just the paged edge", () => {
  const recent = message("recent", 14);
  const page = { messages: [root], before: 7, after: 7 };
  const older = { messages: [message("old", 2), root], after: 7 };
  const earlier = mergeHistoryPage(page, older, "before");
  assert.deepEqual(earlier, { messages: older.messages, before: undefined, after: 7 });
  assert.deepEqual(mergeHistoryPage(earlier, { messages: [recent], before: 14 }, "after"), {
    messages: [...older.messages, recent], before: undefined, after: undefined,
  });
});

test("updates loaded messages and appends only new messages for the active latest timelines", () => {
  const newRoot = message("new-root", 12);
  const newReply = message("new-reply", 13, root.id);
  const editedRoot = { ...root, body: "edited" };
  const next = localHistoryChanges(history(), changes({
    messages: [newReply, newRoot, message("other", 14, newRoot.id), editedRoot, message("unloaded-edit", 1)],
    created: [newReply.id, newRoot.id, "other"], threads: { root: summary(2), [newRoot.id]: summary(1) },
  }));
  assert.deepEqual(next.page.messages, [editedRoot, newRoot]);
  assert.deepEqual(next.thread.root, editedRoot);
  assert.deepEqual(next.thread.page.messages, [first, newReply]);
  assert.equal(next.thread.summary.replyCount, 2);
  assert.equal(next.cursor, 15);
});

test("keeps historical windows contiguous and removes unavailable thread roots", () => {
  const oldWindow = history({ messages: [root], before: 7, after: 7 });
  const nextRoot = message("future", 12);
  const next = localHistoryChanges(oldWindow, changes({ messages: [nextRoot], created: [nextRoot.id] }));
  assert.deepEqual(next.page.messages, [root]);
  assert.equal(next.page.after, 7);

  const removed = localHistoryChanges(next, changes({ removed: [root.id, first.id] }));
  assert.deepEqual(removed.page.messages, []);
  assert.deepEqual(removed.threads, {});
  assert.equal(removed.thread, undefined);
});

test("finds thread roots, reply permalinks, and handoffs in the bounded response", () => {
  const route = history();
  const handoff = message("anchor", 9, root.id, { handoff: { id: "handoff" } });
  route.thread.page.messages.push(handoff);
  assert.equal(findHistoryTarget(route, { kind: "threads", id: root.id }), root);
  assert.equal(findHistoryTarget(route, { kind: "messages", id: first.id }), first);
  assert.equal(findHistoryTarget(route, { kind: "handoffs", id: handoff.handoff.id }), handoff);
  assert.equal(findHistoryTarget(route, { kind: "messages", id: "unavailable" }), undefined);
});

test("applies streamed channel and thread receipts without replacing cached metadata", () => {
  const initial = history();
  const receipt = { ...summary(1), readThrough: first.sequence, unreadCount: 0 };
  const next = applyChannelDelta(initial, delta({ readThrough: root.sequence, threads: { root: receipt } }));
  assert.equal(next.cursor, 15);
  assert.equal(next.channel, initial.channel);
  assert.equal(next.workspace, initial.workspace);
  assert.equal(next.user, initial.user);
  assert.equal(next.readThrough, root.sequence);
  assert.deepEqual(next.thread.summary, receipt);
  assert.deepEqual(next.threads.root, receipt);
  assert.equal(applyChannelDelta(initial, delta()).readThrough, initial.readThrough);
});

test("ignores duplicate deltas and distinguishes a gap from an overlapping HTTP catch-up", () => {
  const initial = history();
  assert.equal(applyChannelDelta(initial, delta({ from: 9, cursor: 10 })), "stale");
  assert.equal(applyChannelDelta(initial, delta({ from: 11 })), "gap");

  const oldPost = message("outside-window", 9);
  const newPost = message("new-post", 11);
  const edited = { ...root, body: "edit" };
  const next = applyChannelDelta(initial, delta({ from: 8, messages: [edited, oldPost, newPost], created: [oldPost.id, newPost.id] }));
  assert.deepEqual(next.page.messages, [edited, newPost]);
  assert.equal(next.cursor, 15);
});

test("validates the streamed payload before advancing the browser cursor", () => {
  const valid = delta({ readThrough: 7 });
  assert.deepEqual(parseChannelDelta(JSON.stringify(valid), "15"), valid);
  assert.equal(parseChannelDelta(JSON.stringify(valid), "14"), undefined);
  assert.equal(parseChannelDelta(JSON.stringify({ ...valid, messages: [null] }), "15"), undefined);
  assert.equal(parseChannelDelta(JSON.stringify({ ...valid, from: 15 }), "15"), undefined);
  assert.equal(parseChannelDelta("not JSON", "15"), undefined);
});
