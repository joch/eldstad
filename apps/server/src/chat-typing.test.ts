import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTypingEvent } from "@eldstad/protocol";
import { createChatTyping } from "./chat-typing.js";

test("typing renews with a bounded lifetime and clears only after the last source stops", () => {
  const events: ChatTypingEvent[] = [];
  const deadlines: number[] = [];
  let now = 1_000;
  const emit = createChatTyping((event, expiresAt) => { events.push(event); deadlines.push(expiresAt); }, () => now);
  const actor = { id: "member", name: "Anna", kind: "person" as const };
  const pulse = (active: boolean, source: string) => emit(actor, "general", null, active, source);

  pulse(true, "first");
  pulse(true, "second");
  pulse(false, "second");
  assert.deepEqual(events, [{ actor, channelId: "general", threadId: null, active: true, ttlMs: 6_000 }]);

  now += 3_000;
  pulse(true, "first");
  pulse(true, "second");
  pulse(false, "first");
  assert.deepEqual(events.map(({ active }) => active), [true, true]);
  assert.deepEqual(deadlines, [7_000, 10_000]);

  pulse(false, "second");
  pulse(false, "second");
  assert.deepEqual(events.map(({ active }) => active), [true, true, false]);

  now += 6_000;
  pulse(true, "first");
  now += 6_001;
  pulse(false, "first");
  assert.deepEqual(events.map(({ active }) => active), [true, true, false, true]);
});

test("typing can restart promptly after a stop, with repeated starts still bounded", () => {
  const states: boolean[] = [];
  let now = 1_000;
  const emit = createChatTyping(({ active }) => states.push(active), () => now);
  const actor = { id: "member", name: "Anna", kind: "person" as const };
  const pulse = (active: boolean) => emit(actor, "general", null, active);

  pulse(true);
  pulse(false);
  now += 300;
  pulse(true);
  pulse(false);
  now += 300;
  pulse(true);
  pulse(false);
  assert.deepEqual(states, [true, false, true, false]);

  now += 3_000;
  pulse(true);
  assert.deepEqual(states, [true, false, true, false, true]);
});
