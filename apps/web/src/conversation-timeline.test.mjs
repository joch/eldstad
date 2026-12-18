import assert from "node:assert/strict";
import test from "node:test";
import { continuesMessageGroup, observeTimelineViewport, threadReplyPreview } from "./conversation-timeline.ts";

const timestamp = (hour, minute) => new Date(2026, 10, 26, hour, minute).toISOString();
const person = (id, extra = {}) => ({ id, name: id, ...extra });
const message = (author, createdAt, extra = {}) => ({ author, createdAt, threadId: null, ...extra });

test("groups nearby messages from the same local person within one conversation day", () => {
  const first = message(person("nora"), timestamp(10, 14));
  const next = message(person("nora", { kind: "person" }), timestamp(10, 19));
  assert.equal(continuesMessageGroup(first, next), true);
  assert.equal(continuesMessageGroup(first, { ...next, createdAt: timestamp(10, 20) }), false);
  assert.equal(continuesMessageGroup(next, first), false);
  assert.equal(continuesMessageGroup(first, { ...next, author: person("kim") }), false);
  assert.equal(continuesMessageGroup(first, { ...next, threadId: "thread" }), false);
  assert.equal(continuesMessageGroup({ ...first, createdAt: timestamp(23, 59) },
    { ...next, createdAt: timestamp(24, 1) }), false);
});

test("keeps external authors, machine messages, and placeholders individually attributed", () => {
  const first = message(person("nora"), timestamp(10, 14));
  for (const extra of [
    { deleted: true }, { handoff: {} }, { slack: {} }, { steeredAgent: true },
    { author: person("nora", { guest: true }) }, { author: person("nora", { workspaceName: "Peer" }) },
    { author: person("nora", { kind: "integration" }) }, { author: person("nora", { kind: "agent" }) },
  ]) {
    assert.equal(continuesMessageGroup(first, { ...first, ...extra }), false);
    assert.equal(continuesMessageGroup({ ...first, ...extra }, first), false);
  }
});

test("uses the latest nondeleted reply and up to three distinct visible authors", () => {
  const alice = person("alice");
  const kim = person("kim");
  const nora = person("nora");
  const peer = person("nora", { workspaceName: "Peer" });
  const deleted = message(person("deleted"), timestamp(10, 7), { deleted: true });
  const replies = [message(alice, timestamp(10, 0)), message(kim, timestamp(10, 1)), message(peer, timestamp(10, 2)),
    message(nora, timestamp(10, 3)), message(nora, timestamp(10, 4)), deleted];
  assert.deepEqual(threadReplyPreview(replies), { people: [nora, peer, kim], latest: timestamp(10, 4) });
  assert.deepEqual(threadReplyPreview([deleted]), { people: [], latest: undefined });
});

function timelineViewport(t, distanceFromEnd) {
  const content = {};
  const observed = new Set();
  const timeline = Object.assign(new EventTarget(), { clientHeight: 600, scrollHeight: 1800, firstElementChild: content });
  let scrollTop = 1200 - distanceFromEnd;
  Object.defineProperty(timeline, "scrollTop", {
    get: () => scrollTop,
    set: (top) => { scrollTop = Math.min(top, timeline.scrollHeight - timeline.clientHeight); },
  });
  let notifyResize;
  const previousObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { notifyResize = callback; }
    observe(element) { observed.add(element); }
    disconnect() { notifyResize = undefined; }
  };
  t.after(() => {
    if (previousObserver) globalThis.ResizeObserver = previousObserver;
    else delete globalThis.ResizeObserver;
  });
  const changed = t.mock.fn();
  const stop = observeTimelineViewport(timeline, changed);
  t.after(stop);
  return {
    timeline, changed,
    resize(height, scrollBeforeResize = false) {
      assert.ok(observed.has(height === timeline.clientHeight ? content : timeline));
      timeline.clientHeight = height;
      if (scrollBeforeResize) timeline.dispatchEvent(new Event("scroll"));
      notifyResize();
    },
  };
}

test("keeps the end visible as keyboard and composer reduce the timeline height", (t) => {
  const { timeline, changed, resize } = timelineViewport(t, 1);
  resize(350, true);
  assert.equal(timeline.scrollTop, timeline.scrollHeight - timeline.clientHeight);
  assert.equal(changed.mock.callCount(), 1);
  resize(290);
  assert.equal(timeline.scrollTop, timeline.scrollHeight - timeline.clientHeight);
  assert.equal(changed.mock.callCount(), 2);
});

test("preserves a reader's scroll position even just above the latest message", (t) => {
  const { timeline, resize } = timelineViewport(t, 0);
  timeline.scrollTop -= 35;
  timeline.dispatchEvent(new Event("scroll"));
  resize(350);
  assert.equal(timeline.scrollTop, 1165);
  timeline.scrollTop = timeline.scrollHeight - timeline.clientHeight;
  timeline.dispatchEvent(new Event("scroll"));
  resize(290);
  assert.equal(timeline.scrollTop, timeline.scrollHeight - timeline.clientHeight);
});

test("does not scroll on the initial observation or while the timeline is hidden", (t) => {
  const { timeline, resize } = timelineViewport(t, 0);
  timeline.scrollTop = 500;
  resize(600);
  assert.equal(timeline.scrollTop, 500);
  timeline.dispatchEvent(new Event("scroll"));
  resize(0, true);
  resize(350);
  assert.equal(timeline.scrollTop, 500);
});

test("keeps a reopened channel at latest as cached cards and images settle", (t) => {
  const { timeline, resize } = timelineViewport(t, 0);
  timeline.scrollHeight += 180;
  timeline.dispatchEvent(new Event("scroll")); // queued by initial positioning
  resize(600);
  assert.equal(timeline.scrollTop, 1380);
  timeline.scrollHeight += 240;
  resize(600);
  assert.equal(timeline.scrollTop, 1620);
});

test("late content respects a small scroll up and a pending permalink jump", (t) => {
  const { timeline, resize } = timelineViewport(t, 0);
  timeline.scrollTop -= 35;
  timeline.dispatchEvent(new Event("scroll"));
  timeline.scrollHeight += 200;
  resize(600);
  assert.equal(timeline.scrollTop, 1165);
  timeline.scrollTop = 1400;
  timeline.dispatchEvent(new Event("scroll"));
  timeline.scrollTop = 230; // target focused before the scroll event arrives
  timeline.scrollHeight += 200;
  resize(600);
  assert.equal(timeline.scrollTop, 230);
});

test("late cards leave an initial unread marker above the end in place", (t) => {
  const { timeline, resize } = timelineViewport(t, 480);
  timeline.scrollHeight += 180;
  resize(600);
  assert.equal(timeline.scrollTop, 720);
});

test("a queued send stays grouped when the previous send receives a later server timestamp", () => {
  const saved = message(person("me"), timestamp(10, 15), { clientSendId: "first" });
  const queued = message(person("me"), timestamp(10, 14), { clientSendId: "second" });
  assert.equal(continuesMessageGroup(saved, queued, true), true);
  assert.equal(continuesMessageGroup(saved, queued), false);
  assert.equal(continuesMessageGroup(saved, { ...queued, createdAt: timestamp(10, 0) }, true), false);
});
