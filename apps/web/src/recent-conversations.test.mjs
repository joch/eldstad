import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRecentConversations, rememberConversation } from "./recent-conversations.ts";

test("stored recents keep only deduplicated conversation identities", () => {
  assert.deepEqual(parseRecentConversations(null), []);
  assert.deepEqual(parseRecentConversations("{"), []);
  assert.deepEqual(parseRecentConversations('{"key":"person:alice"}'), []);
  assert.deepEqual(parseRecentConversations(JSON.stringify([
    "person:alice", "person:alice", null, "draft", "shared:room", "channel:release", "person:", "group:review",
  ])), ["person:alice", "shared:room", "channel:release", "group:review"]);
});

test("opening a conversation moves it to the top and bounds the list", () => {
  const recent = Array.from({ length: 10 }, (_, index) => "channel:" + index);
  assert.equal(rememberConversation(recent, "channel:0"), recent);
  const moved = rememberConversation(recent, "channel:3");
  assert.deepEqual(moved, ["channel:3", ...recent.filter((key) => key !== "channel:3")]);
  assert.deepEqual(rememberConversation(recent, "person:alice"), ["person:alice", ...recent.slice(0, 9)]);
  assert.equal(parseRecentConversations(JSON.stringify([...recent, "person:alice"])).length, 10);
});
