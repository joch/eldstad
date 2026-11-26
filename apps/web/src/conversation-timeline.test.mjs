import assert from "node:assert/strict";
import test from "node:test";
import { continuesMessageGroup, threadReplyPreview } from "./conversation-timeline.ts";

const timestamp = (hour, minute) => new Date(2026, 10, 26, hour, minute).toISOString();
const person = (id, extra = {}) => ({ id, name: id, ...extra });
const message = (author, createdAt, extra = {}) => ({ author, createdAt, threadId: null, ...extra });

test("groups nearby messages from the same local person within one conversation day", () => {
  const first = message(person("nora"), timestamp(10, 14));
  const next = message(person("nora", { kind: "person" }), timestamp(10, 19));
  assert.equal(continuesMessageGroup(first, next), true);
  assert.equal(continuesMessageGroup(first, { ...next, createdAt: timestamp(10, 20) }), false);
  assert.equal(continuesMessageGroup(next, first), false);
  assert.equal(continuesMessageGroup(first, { ...next, author: person("kim") }), false);
  assert.equal(continuesMessageGroup(first, { ...next, threadId: "thread" }), false);
  assert.equal(continuesMessageGroup({ ...first, createdAt: timestamp(23, 59) },
    { ...next, createdAt: timestamp(24, 1) }), false);
});

test("keeps external authors, machine messages, and placeholders individually attributed", () => {
  const first = message(person("nora"), timestamp(10, 14));
  for (const extra of [
    { deleted: true }, { handoff: {} }, { slack: {} }, { steeredAgent: true },
    { author: person("nora", { guest: true }) }, { author: person("nora", { workspaceName: "Peer" }) },
    { author: person("nora", { kind: "integration" }) }, { author: person("nora", { kind: "agent" }) },
  ]) {
    assert.equal(continuesMessageGroup(first, { ...first, ...extra }), false);
    assert.equal(continuesMessageGroup({ ...first, ...extra }, first), false);
  }
});

test("uses the latest nondeleted reply and up to three distinct visible authors", () => {
  const alice = person("alice");
  const kim = person("kim");
  const nora = person("nora");
  const peer = person("nora", { workspaceName: "Peer" });
  const deleted = message(person("deleted"), timestamp(10, 7), { deleted: true });
  const replies = [message(alice, timestamp(10, 0)), message(kim, timestamp(10, 1)), message(peer, timestamp(10, 2)),
    message(nora, timestamp(10, 3)), message(nora, timestamp(10, 4)), deleted];
  assert.deepEqual(threadReplyPreview(replies), { people: [nora, peer, kim], latest: timestamp(10, 4) });
  assert.deepEqual(threadReplyPreview([deleted]), { people: [], latest: undefined });
});
