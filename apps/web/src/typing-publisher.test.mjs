import assert from "node:assert/strict";
import test from "node:test";
import { createTypingPublisher } from "./typing-publisher.ts";

test("typing signals start with input and refresh only on later input after the throttle", async () => {
  let time = 0;
  let connected = false;
  const reports = [];
  const publisher = createTypingPublisher(async (active) => { reports.push(active); }, () => connected, () => time);
  publisher.input("Hello");
  assert.deepEqual(reports, []);
  connected = true;
  publisher.input("Hello!");
  await Promise.resolve();
  time = 2_999;
  publisher.input("Hello!!");
  time = 3_000;
  assert.deepEqual(reports, [true]);
  publisher.input("Hello!!!");
  await Promise.resolve();
  assert.deepEqual(reports, [true, true]);
  publisher.input(" ");
  assert.deepEqual(reports, [true, true, false]);
});

test("a stop follows an in-flight start and a newer edit can start it again", async () => {
  let complete;
  const reports = [];
  const publisher = createTypingPublisher((active) => {
    reports.push(active);
    return new Promise((resolve) => { complete = resolve; });
  }, () => true, () => 0);

  publisher.input("First");
  publisher.stop();
  assert.deepEqual(reports, [true]);
  complete();
  await Promise.resolve();
  assert.deepEqual(reports, [true, false]);

  publisher.input("Second");
  complete();
  await Promise.resolve();
  assert.deepEqual(reports, [true, false, true]);
  complete();
});
