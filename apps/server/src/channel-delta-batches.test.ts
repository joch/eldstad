import assert from "node:assert/strict";
import { test } from "node:test";
import { createChannelDeltaBatches, type ChannelDeltaReader } from "./channel-delta-batches.js";

test("channel delta reads share one batch and queue arrivals during an in-flight read", async () => {
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const calls: Array<{ channelId: string; readers: ChannelDeltaReader[] }> = [];
  const load = createChannelDeltaBatches(async (channelId, readers) => {
    calls.push({ channelId, readers });
    if (calls.length === 1) {
      start();
      await finished;
    }
    return readers.map(({ after }) => ({ kind: "idle", scanned: after }));
  }, 0);
  const reader = (sessionId: string, after: number) => ({ sessionId, after, scanned: after });
  const first = reader("a", 1);
  const second = reader("b", 2);
  const later = reader("c", 3);

  const initial = Promise.all([load("room", first), load("room", second)]);
  await started;
  const next = load("room", later);
  const other = load("other", first);
  assert.deepEqual(await other, { kind: "idle", scanned: 1 });
  finish();

  assert.deepEqual(await initial, [{ kind: "idle", scanned: 1 }, { kind: "idle", scanned: 2 }]);
  assert.deepEqual(await next, { kind: "idle", scanned: 3 });
  assert.deepEqual(calls, [
    { channelId: "room", readers: [first, second] },
    { channelId: "other", readers: [first] },
    { channelId: "room", readers: [later] },
  ]);
});
