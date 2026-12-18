import assert from "node:assert/strict";
import { test } from "node:test";
import { pendingFor, sendQueue, replyDivider, messageRowKey } from "./optimistic-send.ts";

test("identical sends reconcile independently whether the stream or POST wins", () => {
  const make = (key) => ({ channelId: "room", attempt: { body: "same", threadId: null, idempotencyKey: key } });
  const first = make("one");
  const second = make("two");
  const entries = [first, second];
  assert.deepEqual(pendingFor(entries, "room", null, [{ clientSendId: "one", id: "m" }]), [second]);
  assert.deepEqual(pendingFor([{ ...first, confirmedId: "m" }, second], "room", null, [{ id: "m" }]), [second]);
  assert.deepEqual(pendingFor(entries, "other", null, []), []);
  assert.deepEqual(pendingFor(entries, "room", "thread", []), []);
});

test("sends in one conversation stay ordered without blocking another conversation", async () => {
  const enqueue = sendQueue();
  const gate = Promise.withResolvers();
  const calls = [];
  const first = enqueue("room", async () => { calls.push(1); await gate.promise; });
  const second = enqueue("room", async () => { calls.push(2); });
  await enqueue("thread", async () => { calls.push(3); });
  assert.deepEqual(calls, [1, 3]);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls, [1, 3, 2]);
});

test("the first pending reply reserves the divider and keeps its row identity on delivery", () => {
  const entry = { attempt: { idempotencyKey: "local" } };
  const saved = { id: "server", clientSendId: "local" };
  assert.equal(replyDivider(0, [entry]), "1 reply");
  assert.equal(replyDivider(0, [{ ...entry, confirmedId: saved.id }]), "1 reply");
  assert.equal(replyDivider(1, []), "1 reply");
  assert.equal(replyDivider(1, [entry]), "2 replies");
  assert.equal(replyDivider(0, [{ ...entry, error: "offline" }]), "Unsent");
  assert.equal(replyDivider(0, []), undefined);
  assert.equal(messageRowKey(saved), messageRowKey({ id: "placeholder", clientSendId: "local" }));
  assert.notEqual(messageRowKey(saved), messageRowKey({ id: "local" }));
});
