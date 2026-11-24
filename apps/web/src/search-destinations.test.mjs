import assert from "node:assert/strict";
import { test } from "node:test";
import { destinationKey, findDestinations } from "./search-destinations.ts";

const destination = (kind, id, name, detail) => ({ kind, id, name, detail });
const keys = (entries) => entries.map(destinationKey);

test("blank search shows visible recents once, then fills to eight with existing conversations", () => {
  const channels = Array.from({ length: 10 }, (_, index) => destination("channel", String(index), `Room ${index}`));
  const person = { kind: "person", id: "julia", name: "Julia", conversationId: "dm-julia" };
  const groups = findDestinations(
    [...channels, channels[0], person],
    [{ id: "unmessaged", name: "Unmessaged teammate" }],
    ["person:julia", "shared:missing", "channel:4", "person:julia", "person:unmessaged"],
    "   ",
  );

  assert.deepEqual(groups.map(({ label, entries }) => [label, keys(entries)]), [
    ["Recent", ["person:julia", "channel:4"]],
    ["Conversations", ["channel:0", "channel:1", "channel:2", "channel:3", "channel:5", "channel:6"]],
  ]);
  const allRecent = findDestinations(channels, [], keys(channels), "");
  assert.deepEqual(keys(allRecent[0].entries), keys(channels.slice(0, 8)));
  assert.deepEqual(allRecent[1].entries, []);
});

test("typed search ranks exact names, prefixes, word prefixes, substrings, and conversation details", () => {
  const exact = destination("channel", "exact", "Café");
  const prefix = destination("channel", "prefix", "Cafeteria");
  const word = destination("channel", "word", "Daily--Café_notes");
  const substring = destination("group", "substring", "VivaCafé");
  const detail = destination("shared", "detail", "Support", "Café Collective");
  const hidden = destination("channel", "hidden", "Unrelated news");

  const groups = findDestinations([detail, substring, hidden, word, prefix, exact], [], [], " CAFe ");

  assert.deepEqual(groups, [{ label: "Conversations and people", entries: [exact, prefix, word, substring, detail] }]);
  assert.deepEqual(findDestinations([word, exact], [], [], "notes   DAILY"), [
    { label: "Conversations and people", entries: [word] },
  ]);
  assert.deepEqual(findDestinations([word, exact], [], ["person:missing"], "missing"), [
    { label: "Conversations and people", entries: [] },
  ]);
});

test("prefixes narrow destination kinds while existing person routes win over directory duplicates", () => {
  const local = destination("channel", "ana", "Ana");
  const shared = destination("shared", "ana", "Ana friends");
  const group = destination("group", "ana", "Ana project");
  const direct = { kind: "person", id: "ana", name: "Ána", avatarId: "own-avatar", conversationId: "dm-ana" };
  const people = [{ id: "ana", name: "Ana" }, { id: "anabelle", name: "Anabelle", avatarId: "new-avatar" }];
  const targets = [group, shared, direct, local];

  assert.deepEqual(findDestinations(targets, people, [], "# ana")[0].entries, [local, shared]);
  assert.deepEqual(findDestinations(targets, people, [], "#")[0].entries, [local, shared]);
  assert.deepEqual(findDestinations(targets, people, [], "@ ANA")[0].entries, [direct, { kind: "person", ...people[1] }]);
  assert.deepEqual(findDestinations(targets, people, [], "@")[0].entries, [direct, { kind: "person", ...people[1] }]);
});

test("typed search caps mixed destinations at six and deduplicates by kind and id", () => {
  const channels = ["Room", "Room Alpha", "Room Beta", "Room Eta", "Room Gamma"].map((name, index) => destination("channel", String(index), name));
  const people = ["Room Delta", "Room Zeta"].map((name, index) => ({ id: String(index), name }));
  const [{ entries }] = findDestinations([...channels, channels[0]], [...people, people[0]], [], "room");

  assert.deepEqual(keys(entries), ["channel:0", "channel:1", "channel:2", "person:0", "channel:3", "channel:4"]);
});
