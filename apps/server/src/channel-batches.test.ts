import assert from "node:assert/strict";
import { test } from "node:test";
import { createChannelBatches } from "./channel-batches.js";

test("bounded channel batches reject overflow and keep request order across batches", async (t) => {
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  t.after(finish);
  const calls: number[][] = [];
  const load = createChannelBatches<number, string>(async (_channelId, requests) => {
    calls.push(requests);
    if (calls.length === 1) {
      start();
      await finished;
    }
    return requests.map((request) => `result ${request}`);
  }, 0, { maxBatchSize: 2, maxPending: 3 });

  const first = [load("room", 1), load("room", 2), load("room", 3)];
  const overflow = load("other", 4);
  void overflow.catch(() => {});
  await started;
  const later = [load("room", 5), load("room", 6)];
  const stillFull = load("room", 7);
  void stillFull.catch(() => {});
  finish();

  await assert.rejects(overflow, { statusCode: 503 });
  await assert.rejects(stillFull, { statusCode: 503 });
  assert.deepEqual(await Promise.all([...first, ...later]), ["result 1", "result 2", "result 3", "result 5", "result 6"]);
  assert.deepEqual(calls, [[1, 2], [3, 5], [6]]);
});
