import assert from "node:assert/strict";
import { test } from "node:test";
import { isSidebarSwipeStart, sidebarSwipeProgress } from "./sidebar-swipe.ts";

test("a sidebar swipe starts near the left side, beyond the browser's edge gesture", () => {
  assert.equal(isSidebarSwipeStart(4), false);
  assert.equal(isSidebarSwipeStart(44), false);
  assert.equal(isSidebarSwipeStart(90), true);
  assert.equal(isSidebarSwipeStart(160), true);
  assert.equal(isSidebarSwipeStart(200), false);
});

test("a deliberate right swipe can be claimed before it moves far enough to open the sidebar", () => {
  const start = { clientX: 44, clientY: 300 };
  assert.equal(sidebarSwipeProgress(start, { clientX: 55, clientY: 308 }), "pending");
  assert.equal(sidebarSwipeProgress(start, { clientX: 56, clientY: 304 }), "claim");
  assert.equal(sidebarSwipeProgress(start, { clientX: 100, clientY: 305 }), "claim");
  assert.equal(sidebarSwipeProgress(start, { clientX: 115, clientY: 350 }), "pending");
  assert.equal(sidebarSwipeProgress(start, { clientX: 130, clientY: 319 }), "open");
});

test("vertical scrolling and a leftward swipe cancel the gesture", () => {
  const start = { clientX: 44, clientY: 300 };
  assert.equal(sidebarSwipeProgress(start, { clientX: 49, clientY: 315 }), "cancel");
  assert.equal(sidebarSwipeProgress(start, { clientX: 52, clientY: 284 }), "cancel");
  assert.equal(sidebarSwipeProgress(start, { clientX: 31, clientY: 300 }), "cancel");
});
