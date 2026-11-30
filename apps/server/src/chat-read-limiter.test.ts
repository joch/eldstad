import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import { createChatReadLimiter } from "./chat-read-limiter.js";

const response = () => new ServerResponse(new IncomingMessage(new Socket()));

test("chat reads queue in order and a disconnected request gives back its pending place", async () => {
  const run = createChatReadLimiter(1, 2);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const sequence: string[] = [];
  const first = run(response(), async () => {
    sequence.push("first");
    await held;
    throw new Error("Read failed");
  });
  const abandonedResponse = response();
  const abandoned = run(abandonedResponse, async () => assert.fail("Disconnected read reached the database"));
  const second = run(response(), async () => { sequence.push("second"); });
  await assert.rejects(run(response(), async () => assert.fail("A full queue admitted another read")), { statusCode: 503 });
  abandonedResponse.emit("close");
  assert.equal(await abandoned, undefined);
  const third = run(response(), async () => { sequence.push("third"); });
  assert.deepEqual(sequence, ["first"]);

  release();
  await assert.rejects(first, /Read failed/);
  await Promise.all([second, third]);
  assert.deepEqual(sequence, ["first", "second", "third"]);
});

test("a disconnected in-flight read holds its slot until the database work settles", async () => {
  const run = createChatReadLimiter(1, 1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const client = response();
  const first = run(client, () => held);
  let started = false;
  const next = run(response(), async () => { started = true; });

  client.emit("close");
  await Promise.resolve();
  assert.equal(started, false);
  release();
  await Promise.all([first, next]);
  assert.equal(started, true);
});

test("interactive reads can overtake background work one at a time within the same queue cap", async () => {
  const run = createChatReadLimiter(1, 4);
  let release!: () => void;
  const held = run(response(), () => new Promise<void>((resolve) => { release = resolve; }));
  const order: string[] = [];
  const entry = (name: string) => async () => { order.push(name); };
  const firstBackground = run(response(), entry("directory"));
  const secondBackground = run(response(), entry("activity"));
  const firstHistory = run(response(), entry("first history"), "interactive");
  const secondHistory = run(response(), entry("second history"), "interactive");

  await assert.rejects(run(response(), entry("overflow"), "interactive"), { statusCode: 503 });
  release();
  await Promise.all([held, firstBackground, firstHistory, secondBackground, secondHistory]);
  assert.deepEqual(order, ["first history", "directory", "second history", "activity"]);
});
