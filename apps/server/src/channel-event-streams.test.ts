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
