import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceLive } from "./workspace-live.ts";

const snapshot = { directory: "full", activity: true };

class Stream extends EventTarget {
  close() {}

  ready() {
    this.dispatchEvent(new Event("workspace-ready"));
  }

  disconnect() {
    this.dispatchEvent(new Event("error"));
  }

  push(update) {
    this.dispatchEvent(new MessageEvent("workspace", { data: JSON.stringify(update) }));
  }
}

test("first connection and normal room switches reconcile immediately", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const live = createWorkspaceLive(() => 0.5);
  const updates = [];
  live.subscribe((update) => updates.push(update));
  const first = new Stream();
  const detach = live.attach(first);
  assert.equal(live.staggerResume(), false);
  first.ready();
  detach();
  const second = new Stream();
  live.attach(second);
  first.disconnect();
  second.ready();
  assert.equal(live.ready(), true);
  assert.deepEqual(updates, [snapshot, snapshot]);
});

test("reconnect and browser resume share a delayed snapshot while live updates stay immediate", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const live = createWorkspaceLive(() => 0.5);
  const updates = [];
  live.subscribe((update) => updates.push(update));
  const stream = new Stream();
  live.attach(stream);
  stream.ready();

  live.markInterrupted();
  stream.disconnect();
  assert.equal(live.ready(), false);
  assert.equal(live.staggerResume(), true);
  stream.ready();
  assert.equal(live.ready(), true);
  const badge = { rooms: [{ id: "other-room", unread: true, cursor: 2 }] };
  stream.push(badge);
  assert.equal(live.staggerResume(), true);
  assert.equal(live.reconciliationPending(), true);
  t.mock.timers.tick(1_249);
  assert.deepEqual(updates, [snapshot, badge]);
  t.mock.timers.tick(1);
  assert.deepEqual(updates, [snapshot, badge, snapshot]);
  assert.equal(live.reconciliationPending(), false);
  assert.equal(live.staggerResume(), false);
});

test("a detached retry cancels its timer and preserves reconciliation for the next stream", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const live = createWorkspaceLive(() => 0.5);
  const updates = [];
  live.subscribe((update) => updates.push(update));
  const first = new Stream();
  const detach = live.attach(first);
  first.ready();
  first.disconnect();
  first.ready();
  detach();
  t.mock.timers.tick(1_250);
  assert.deepEqual(updates, [snapshot]);

  const replacement = new Stream();
  live.attach(replacement);
  assert.equal(live.staggerResume(), true);
  replacement.disconnect();
  t.mock.timers.tick(1_250);
  assert.deepEqual(updates, [snapshot, snapshot]); // A resume still refreshes without an SSE handshake.
  replacement.ready();
  t.mock.timers.tick(1_250);
  assert.deepEqual(updates, [snapshot, snapshot, snapshot]);
});

test("typing goes only to live typing subscribers and clears when the stream disconnects", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const live = createWorkspaceLive();
  const updates = [];
  const typing = [];
  live.subscribe((update) => updates.push(update));
  live.subscribeTyping((event) => typing.push(event));
  const stream = new Stream();
  const detach = live.attach(stream);
  const signal = { channelId: "room", threadId: "thread", actor: { id: "alice", name: "Alice", kind: "person" },
    active: true, expiresAt: 7_000 };
  const pushTyping = (data) => stream.dispatchEvent(new MessageEvent("typing", { data }));
  pushTyping(JSON.stringify(signal));
  stream.ready();
  pushTyping(JSON.stringify({ ...signal, expiresAt: 1_000 }));
  pushTyping("not json");
  pushTyping(JSON.stringify({ ...signal, actor: null }));
  pushTyping(JSON.stringify(signal));
  assert.deepEqual(typing, [signal]);
  stream.disconnect();
  pushTyping(JSON.stringify(signal));
  assert.deepEqual(typing, [signal, undefined]);
  const replacement = new Stream();
  live.attach(replacement);
  replacement.ready();
  detach();
  stream.ready();
  pushTyping(JSON.stringify(signal));
  replacement.dispatchEvent(new MessageEvent("typing", { data: JSON.stringify({ ...signal, active: false }) }));
  assert.deepEqual(typing, [signal, undefined, undefined, { ...signal, active: false }]);
  assert.deepEqual(updates, [snapshot]);
});
