import assert from "node:assert/strict";
import { test } from "node:test";
import { createChannelEventStreams } from "./channel-event-streams.js";

test("channel streams enforce per-member and instance limits and release slots once", () => {
  const streams = createChannelEventStreams({ perMemberLimit: 1, instanceLimit: 2 });
  const first = streams.reserve("first");
  assert.throws(() => streams.reserve("first"), { statusCode: 429 });

  const second = streams.reserve("second");
  assert.throws(() => streams.reserve("third"), { statusCode: 503 });

  first.release();
  first.release();
  const replacement = streams.reserve("first");
  assert.throws(() => streams.reserve("third"), { statusCode: 503 });
  second.release();
  replacement.release();
});

test("operators can raise the instance limit while legacy streams keep their own cap", () => {
  const streams = createChannelEventStreams({ instanceLimit: 600 });
  for (let member = 0; member < 64; member++) streams.reserve(String(member));
  assert.throws(() => streams.reserve("extra-legacy"), { statusCode: 503 });

  const batched = streams.reserve("batched", "general", true);
  for (let member = 65; member < 600; member++) streams.reserve(String(member), "general", true);
  assert.throws(() => streams.reserve("extra-batched", "general", true), { statusCode: 503 });
  batched.release();
  assert.doesNotThrow(() => streams.reserve("extra-batched", "general", true));
  streams.close();
});

test("closing the server aborts reserved streams and prevents new ones", () => {
  const streams = createChannelEventStreams();
  const { controller, release } = streams.reserve("member");
  streams.close();
  assert.ok(controller.signal.aborted);
  release();
  assert.throws(() => streams.reserve("member"), { statusCode: 503 });
});

test("live wake-ups reach the selected channel and viewer and coalesce while a stream is busy", async () => {
  const streams = createChannelEventStreams();
  const first = streams.reserve("first", "general");
  const second = streams.reserve("second", "general");
  const other = streams.reserve("first", "private");
  const defaultChannel = streams.reserve("first");

  streams.wake({ channelId: "general", memberId: "first" });
  streams.wake({ channelId: "general", memberId: "first" });
  assert.deepEqual(await Promise.all([first, second, other, defaultChannel].map((stream) => stream.waitForChange(0))),
    [true, false, false, true]);
  assert.equal(await first.waitForChange(0), false);

  const waiting = other.waitForChange(1_000);
  streams.wake({ memberId: "first" });
  assert.equal(await waiting, true);
  assert.equal(await second.waitForChange(0), false);

  const closing = second.waitForChange(1_000);
  streams.close();
  assert.equal(await closing, false);
});

test("workspace updates share a stream without waking its selected-channel reader", async () => {
  const streams = createChannelEventStreams();
  const combined = streams.reserve("member", "general", true, true);
  const account = streams.reserve("member", undefined, true, true);
  const legacy = streams.reserve("member", "general", true);
  const stranger = streams.reserve("stranger", undefined, true, true);

  streams.publishWorkspace("member", { rooms: [{ id: "room", cursor: 12, unread: true }] });
  streams.publishWorkspace("member", { rooms: [{ id: "room", cursor: 11, unread: false }], activity: true });
  for (const stream of [combined, account]) {
    assert.equal(await stream.waitForChange(0), true);
    assert.equal(stream.takeChannelChange(), false);
    assert.deepEqual(stream.takeWorkspaceUpdate()?.rooms, [{ id: "room", cursor: 12, unread: true }]);
  }
  assert.equal(await stranger.waitForChange(0), false);
  assert.equal(await legacy.waitForChange(0), false);
  streams.wake({ channelId: "general" });
  assert.equal(await combined.waitForChange(0), true);
  assert.equal(combined.takeChannelChange(), true);
  assert.equal(await account.waitForChange(0), false);
  account.release();
  combined.release();
  assert.deepEqual(streams.workspaceMemberIds(), ["stranger"]);
  streams.close();
});

test("typing reaches only other modern viewers of the selected channel and never advances message reads", async () => {
  const streams = createChannelEventStreams();
  const actor = streams.reserve("actor", "room", true, true);
  const viewer = streams.reserve("viewer", "room", true, true);
  const legacy = streams.reserve("legacy", "room", true);
  const inactive = streams.reserve("inactive", undefined, true, true);
  const otherRoom = streams.reserve("other", "other-room", true, true);
  const event = {
    actor: { id: "actor", name: "Anna", kind: "person" as const }, channelId: "room", threadId: "thread",
    active: true, ttlMs: 6_000,
  };
  const expiresAt = performance.now() + 6_000;
  streams.publishTyping(event, expiresAt);
  streams.publishTyping({ ...event, active: false }, expiresAt);

  assert.equal(await viewer.waitForChange(0), true);
  assert.equal(viewer.takeChannelChange(), false);
  assert.equal(viewer.takeWorkspaceUpdate(), undefined);
  assert.equal(viewer.takeTypingFrames(), `event: typing\ndata: ${JSON.stringify({ ...event, active: false })}\n\n`);
  assert.equal(viewer.takeTypingFrames(), "");
  for (const stream of [actor, legacy, inactive, otherRoom]) {
    assert.equal(await stream.waitForChange(0), false);
    assert.equal(stream.takeTypingFrames(), "");
  }

  streams.publishTyping(event, performance.now() - 1);
  assert.equal(viewer.takeTypingFrames(), "");
  streams.publishTyping(event, expiresAt);
  streams.wake({ channelId: "room", memberId: "viewer", access: true });
  assert.equal(viewer.takeTypingFrames(), "");

  viewer.release();
  const reconnected = streams.reserve("viewer", "room", true, true);
  assert.equal(reconnected.takeTypingFrames(), "");
  streams.close();
});
