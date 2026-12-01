import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTypingEvent } from "@eldstad/protocol";
import { createChatTyping } from "./chat-typing.js";

test("typing renews with a bounded lifetime and clears only after the last source stops", () => {
  const events: ChatTypingEvent[] = [];
  let now = 1_000;
  const emit = createChatTyping((event) => events.push(event), () => now);
  const actor = { id: "member", name: "Anna", kind: "person" as const };
  const pulse = (active: boolean, source: string) => emit(actor, "general", null, active, source);

  pulse(true, "first");
  pulse(true, "second");
  pulse(false, "second");
  assert.deepEqual(events, [{ actor, channelId: "general", threadId: null, active: true, expiresAt: 7_000 }]);

  now += 3_000;
  pulse(true, "first");
  pulse(true, "second");
  pulse(false, "first");
  assert.deepEqual(events.map(({ active, expiresAt }) => [active, expiresAt]), [[true, 7_000], [true, 10_000]]);

  pulse(false, "second");
  pulse(false, "second");
  assert.deepEqual(events.map(({ active }) => active), [true, true, false]);

  now += 6_000;
  pulse(true, "first");
  now += 6_001;
  pulse(false, "first");
  assert.deepEqual(events.map(({ active }) => active), [true, true, false, true]);
});
