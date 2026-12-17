import assert from "node:assert/strict";
import test from "node:test";
import { channelGroupKey, groupedChannelKeys, moveChannelGroup, parseCollapsedChannelGroupIds, visibleGroupChannelKeys } from "./channel-groups.ts";

test("a collapsed group shows only visible unread channels", () => {
  const unread = channelGroupKey("channel", "one");
  const received = channelGroupKey("shared", "one");
  const read = channelGroupKey("channel", "two");
  const hidden = channelGroupKey("channel", "three");
  const channels = [unread, received, read, hidden];
  const rows = new Map([[unread, { unread: true }], [received, {}], [read, { unread: false }]]);

  assert.deepEqual([...groupedChannelKeys([{ channels }])], channels);
  assert.deepEqual(visibleGroupChannelKeys(channels, rows, true), [unread]);
  assert.deepEqual(visibleGroupChannelKeys(channels, rows, false), [unread, received, read]);
});

test("personal collapse preferences only accept a list of group IDs", () => {
  assert.deepEqual([...parseCollapsedChannelGroupIds(JSON.stringify(["work", "pals", "work", null, "", { id: "old-group" }]))], ["work", "pals"]);
  assert.equal(parseCollapsedChannelGroupIds("corrupt").size, 0);
  assert.equal(parseCollapsedChannelGroupIds('{"work":true}').size, 0);
});

test("moving a whole channel group is stable in either direction and leaves inputs untouched", () => {
  const ids = Object.freeze(["work", "projects", "notifications"]);
  assert.deepEqual(moveChannelGroup(ids, "notifications", "work"), ["notifications", "work", "projects"]);
  assert.deepEqual(moveChannelGroup(ids, "work", "notifications"), ["projects", "notifications", "work"]);
  assert.deepEqual(moveChannelGroup(ids, "projects", "work"), ["projects", "work", "notifications"]);
  assert.equal(moveChannelGroup(ids, "work", "work"), undefined);
  assert.equal(moveChannelGroup(ids, "missing", "work"), undefined);
  assert.equal(moveChannelGroup(ids, "work", "missing"), undefined);
});
