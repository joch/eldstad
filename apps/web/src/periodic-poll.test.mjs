import assert from "node:assert/strict";
import { test } from "node:test";
import { nextPollDelay, startPeriodicPoll } from "./periodic-poll.ts";

test("poll delay varies by up to twenty percent around the configured interval", () => {
  assert.equal(nextPollDelay(5_000, () => 0), 4_000);
  assert.equal(nextPollDelay(12_000, () => 0.5), 12_000);
  assert.equal(nextPollDelay(15_000, () => 0.99999), 18_000);
});

test("a periodic poll chooses a new delay each time and stops on cleanup", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delays = [4, 6, 5];
  const refresh = t.mock.fn();
  const stop = startPeriodicPoll(refresh, () => delays.shift());

  t.mock.timers.tick(3);
  assert.equal(refresh.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(refresh.mock.callCount(), 1);
  t.mock.timers.tick(5);
  assert.equal(refresh.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(refresh.mock.callCount(), 2);

  stop();
  t.mock.timers.tick(10);
  assert.equal(refresh.mock.callCount(), 2);
});
