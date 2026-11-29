import assert from "node:assert/strict";
import test from "node:test";
import { applyChannelDirectoryState, applyRoomUnread } from "./channel-directory.ts";

const room = (id, fields = {}) => ({ id, name: id, visibility: "private", unread: false, ...fields });
const archivedAt = "2026-11-29T00:00:00Z";
const general = room("general", { visibility: "workspace", canManageSettings: true });
const privateRoom = room("private");
const archived = room("archived", { archivedAt });
const group = { id: "project", name: "Project", channels: ["channel:general", "channel:private", "shared:external"] };
const oldDm = { id: "old", direct: { unread: false } };
const directory = {
  workspace: { id: "workspace" }, channels: [general, privateRoom], archivedChannels: [archived],
  channelGroups: [group], directMessages: [oldDm], defaultChannelId: general.id, profileVersion: "1",
};
const state = (rooms, directMessages = [], defaultChannelId = general.id) =>
  ({ rooms, directMessages, defaultChannelId, profileVersion: "2" });

test("patches room unread state and replaces current DMs without changing metadata", () => {
  const newDm = { id: "new", direct: { unread: true, latestMessage: { body: "hello" } } };
  const next = applyChannelDirectoryState(directory, state([
    { id: privateRoom.id, unread: true, archived: false },
    { id: general.id, unread: false, archived: false },
    { id: archived.id, unread: false, archived: true },
  ], [newDm, oldDm], privateRoom.id));

  assert.equal(next.structureChanged, false);
  assert.equal(next.directory.channels[0], general);
  assert.deepEqual(next.directory.channels[1], { ...privateRoom, unread: true });
  assert.deepEqual(next.directory.archivedChannels, [archived]);
  assert.equal(next.directory.channelGroups, directory.channelGroups);
  assert.equal(next.directory.defaultChannelId, privateRoom.id);
  assert.equal(next.directory.profileVersion, "2");
  assert.deepEqual(next.directory.directMessages, [newDm, oldDm]);
});

test("removes stale room and group rows while fresh metadata is pending", () => {
  const next = applyChannelDirectoryState(directory, state([
    { id: privateRoom.id, unread: true, archived: false },
    { id: archived.id, unread: false, archived: false },
    { id: "joined", unread: true, archived: true },
  ], [], privateRoom.id));

  assert.equal(next.structureChanged, true);
  assert.deepEqual(next.directory.channels, [{ ...privateRoom, unread: true }]);
  assert.deepEqual(next.directory.channelGroups[0].channels, ["channel:private", "shared:external"]);
  assert.equal(next.directory.defaultChannelId, privateRoom.id);
  assert.equal(next.directory.archivedChannels, undefined);
  assert.deepEqual(next.directory.directMessages, []);
});

test("requests metadata for an added room and withholds an invalid default", () => {
  const added = { id: "joined", unread: false, archived: false };
  const next = applyChannelDirectoryState(directory, state([
    added,
    { id: general.id, unread: false, archived: false },
    { id: privateRoom.id, unread: false, archived: false },
    { id: archived.id, unread: false, archived: true },
  ]));
  assert.equal(next.structureChanged, true);
  assert.deepEqual(next.directory.channels, directory.channels);

  assert.deepEqual(applyChannelDirectoryState(directory, state([
    added, { id: general.id, unread: false, archived: false },
  ], [], added.id)), { directory: undefined, structureChanged: true });
});

test("room deltas preserve a newer unread state across stale pushes and snapshots", () => {
  const next = applyRoomUnread(directory, [{ id: "private", unread: true, cursor: 20 }]);
  assert.deepEqual(next.channels[1], { ...privateRoom, unread: true, unreadCursor: 20 });
  assert.equal(applyRoomUnread(next, [{ id: "private", unread: false, cursor: 19 }]), next);
  assert.equal(applyRoomUnread(next, [{ id: "removed", unread: true, cursor: 23 }]), next);

  const caughtUp = applyChannelDirectoryState(next, state([
    { id: general.id, unread: false, archived: false, unreadCursor: 5 },
    { id: privateRoom.id, unread: false, archived: false, unreadCursor: 19 },
    { id: archived.id, unread: false, archived: true, unreadCursor: 10 },
  ]));
  assert.equal(caughtUp.directory.channels[1], next.channels[1]);
});
