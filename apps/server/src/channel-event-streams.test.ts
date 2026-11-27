import assert from "node:assert/strict";
import { test } from "node:test";
import { createChannelEventStreams } from "./channel-event-streams.js";

test("channel streams enforce per-member and instance limits and release slots once", () => {
  const streams = createChannelEventStreams(1, 2);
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

test("closing the server aborts reserved streams and prevents new ones", () => {
  const streams = createChannelEventStreams();
  const { controller, release } = streams.reserve("member");
  streams.close();
  assert.ok(controller.signal.aborted);
  release();
  assert.throws(() => streams.reserve("member"), { statusCode: 503 });
});
