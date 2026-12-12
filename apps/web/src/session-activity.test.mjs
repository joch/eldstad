import assert from "node:assert/strict";
import { test } from "node:test";
import { watchSessionActivity } from "./session-activity.ts";

test("renew on visible input only, back off after interruption and stop on workspace teardown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const page = Object.assign(new EventTarget(), { hidden: true });
  const signals = [];
  const stop = watchSessionActivity(async (signal) => {
    signals.push(signal);
    if (signals.length === 1) throw new Error("offline");
  }, page);
  const input = (type) => page.dispatchEvent(new Event(type));
  input("keydown");
  page.hidden = false;
  input("visibilitychange");
  assert.equal(signals.length, 0);
  input("pointerdown");
  input("wheel");
  await Promise.resolve();
  input("keydown");
  assert.equal(signals.length, 1);
  t.mock.timers.tick(60_000);
  input("wheel");
  await Promise.resolve();
  t.mock.timers.tick(3_599_999);
  input("pointerdown");
  assert.equal(signals.length, 2);
  t.mock.timers.tick(1);
  input("keydown");
  assert.equal(signals.length, 3);
  stop();
  assert.ok(signals.at(-1).aborted);
  await Promise.resolve();
  t.mock.timers.tick(3_600_000);
  input("keydown");
  assert.equal(signals.length, 3);
});
