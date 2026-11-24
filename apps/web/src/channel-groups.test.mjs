import assert from "node:assert/strict";
import test from "node:test";
import { channelGroupKey, groupedChannelKeys, parseChannelGroups, setChannelGroup } from "./channel-groups.ts";

test("channel groups keep one assignment per local or shared conversation", () => {
  const local = channelGroupKey("channel", "one");
  const shared = channelGroupKey("shared", "one");
  const groups = parseChannelGroups(JSON.stringify([
    { id: "work", name: " Work ", collapsed: true, channels: [local, shared, local, "person:two"] },
    { id: "pals", name: "Pals", channels: [local] },
    { id: "other", name: "work", channels: [] },
  ]));
  assert.deepEqual(groups, [
    { id: "work", name: "Work", collapsed: true, channels: [local, shared] },
    { id: "pals", name: "Pals", collapsed: false, channels: [] },
  ]);
  const moved = setChannelGroup(groups, shared, "pals");
  assert.deepEqual(moved[0].channels, [local]);
  assert.deepEqual(moved[1].channels, [shared]);
  assert.equal(moved[0].collapsed, true);
  assert.deepEqual([...groupedChannelKeys(setChannelGroup(moved, local, undefined))], [shared]);
  assert.deepEqual(parseChannelGroups("corrupt"), []);
});
