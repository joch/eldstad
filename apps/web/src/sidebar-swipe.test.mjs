import assert from "node:assert/strict";
import { test } from "node:test";
import { isSidebarSwipeStart, sidebarSwipeProgress } from "./sidebar-swipe.ts";

test("a sidebar swipe starts near the left side, beyond the browser's edge gesture", () => {
  assert.equal(isSidebarSwipeStart(4), false);
  assert.equal(isSidebarSwipeStart(26), false);
  assert.equal(isSidebarSwipeStart(44), true);
  assert.equal(isSidebarSwipeStart(90), true);
  assert.equal(isSidebarSwipeStart(180), false);
});

test("only a deliberate, mostly horizontal swipe to the right can open the sidebar", () => {
  const start = { clientX: 44, clientY: 300 };
  assert.equal(sidebarSwipeProgress(start, { clientX: 55, clientY: 308 }), "pending");
  assert.equal(sidebarSwipeProgress(start, { clientX: 100, clientY: 305 }), "pending");
  assert.equal(sidebarSwipeProgress(start, { clientX: 115, clientY: 350 }), "pending");
  assert.equal(sidebarSwipeProgress(start, { clientX: 130, clientY: 319 }), "open");
});

test("vertical scrolling and a leftward swipe cancel the gesture", () => {
  const start = { clientX: 44, clientY: 300 };
  assert.equal(sidebarSwipeProgress(start, { clientX: 49, clientY: 315 }), "cancel");
  assert.equal(sidebarSwipeProgress(start, { clientX: 52, clientY: 284 }), "cancel");
  assert.equal(sidebarSwipeProgress(start, { clientX: 31, clientY: 300 }), "cancel");
});
