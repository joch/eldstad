import assert from "node:assert/strict";
import { test } from "node:test";
import { draftScope, draftStoragePrefix, isSyncableDraftScope, parseDraftScope, parseSavedDraft, readSavedDrafts, serializeSavedDraft } from "./composer-draft-storage.ts";

const threadId = "f131360f-1697-4009-b55c-9e82f3fdb27d";
const attachmentId = "760b0f41-66c8-4de7-b264-2f5cc9094832";
const idempotencyKey = "7c526a27-fc48-454d-9512-3a091d27b12b";
const channelId = "99ecd99f-b12e-4fcc-91d1-582e3f62a41b";
const channelScope = draftScope("local", channelId);
const threadScope = draftScope("local", channelId, threadId);
const sharedScope = draftScope("shared", channelId, threadId);
const forumScope = draftScope("forum", channelId);

test("draft scopes distinguish a channel, its exact thread, and a shared channel", () => {
  assert.deepEqual(parseDraftScope(channelScope), { kind: "local", channelId });
  assert.deepEqual(parseDraftScope(threadScope), { kind: "local", channelId, threadId });
  assert.deepEqual(parseDraftScope(sharedScope), { kind: "shared", channelId, threadId });
  assert.equal(parseDraftScope(`${threadScope}:extra`), undefined);
  assert.equal(parseDraftScope(`local:${channelId},${channelId}:`), undefined);
  assert.equal(parseDraftScope("local::thread"), undefined);
  assert.equal(parseDraftScope("__proto__"), undefined);
});

test("storage keeps unfinished text and UTF-16 reference ranges without transient files or errors", () => {
  const text = " 🧪 @Nora Lind, ready?\n";
  const references = [{ kind: "user", id: "nora", start: 4, end: 14 }];
  const raw = serializeSavedDraft({
    text, references, attachments: [{ id: attachmentId, previewUrl: "blob:private" }], sending: true, error: "Connection lost",
  });
  assert.deepEqual(JSON.parse(raw), { text, references });
  assert.deepEqual(parseSavedDraft(raw, channelScope), { text, references });
  assert.deepEqual(parseSavedDraft(JSON.stringify({ text, references: [{ ...references[0], start: -1 }] }), channelScope), { text });
  assert.equal(serializeSavedDraft({ text: " \n ", references: [], attachments: [{ id: attachmentId }] }), null);
});

test("an unconfirmed attachment send keeps its original idempotency key and payload across reload", () => {
  const attempt = { body: "", idempotencyKey, threadId, attachmentIds: [attachmentId] };
  const raw = serializeSavedDraft({ text: "", attempt });
  assert.deepEqual(parseSavedDraft(raw, threadScope), { text: "", attempt });
  assert.equal(parseSavedDraft(raw, channelScope), undefined);
  assert.equal(parseSavedDraft(raw, sharedScope), undefined);
});

test("forum titles and retry payloads persist together in a browser-only draft", () => {
  const title = "  Search suggestions  ";
  const text = "Show recent posts first.";
  const attempt = { body: text, title: title.trim(), idempotencyKey, threadId: null };
  assert.deepEqual(parseDraftScope(forumScope), { kind: "forum", channelId });
  assert.equal(parseDraftScope(draftScope("forum", channelId, threadId)), undefined);
  assert.equal(isSyncableDraftScope(forumScope), false);
  assert.equal(isSyncableDraftScope(channelScope), true);
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text: "", title }), forumScope), { text: "", title });
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title, attempt }), forumScope), { text, title, attempt });
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title: "A different title", attempt }), forumScope),
    { text, title: "A different title" });
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title, attempt }), channelScope), { text });
});

test("only forum drafts restore selected post tags and matching retry payloads", () => {
  const title = "Search suggestions";
  const text = "Show recent posts first.";
  const tagIds = [attachmentId];
  const attempt = { body: text, title, idempotencyKey, threadId: null, tagIds };
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title, tagIds, attempt }), forumScope), { text, title, tagIds, attempt });
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title, tagIds, attempt }), channelScope), { text });
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title, tagIds: [threadId], attempt }), forumScope),
    { text, title, tagIds: [threadId] });
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, title, tagIds: ["invalid"], attempt }), forumScope), { text, title });
});

test("invalid retry metadata leaves a draft editable rather than reusing the wrong payload", () => {
  const text = " @Nora Lind, ready?\n";
  const references = [{ kind: "user", id: "nora", start: 1, end: 11 }];
  const attempt = { body: text.trim(), idempotencyKey, threadId,
    references: [{ ...references[0], start: 0, end: 10 }] };
  assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, references, attempt }), threadScope), { text, references, attempt });
  for (const changed of [
    { body: "Different text" },
    { attachmentIds: [attachmentId, attachmentId] },
    { threadId: null },
    { references: [{ ...attempt.references[0], end: 999 }] },
  ]) {
    assert.deepEqual(parseSavedDraft(serializeSavedDraft({ text, references, attempt: { ...attempt, ...changed } }), threadScope),
      { text, references });
  }
});

test("only valid drafts from the signed-in user's storage namespace are restored", () => {
  const prefix = draftStoragePrefix("user");
  const drafts = new Map([
    [prefix + channelScope, '{"text":"Channel draft"}'],
    [prefix + threadScope, '{"text":"Thread draft"}'],
    [prefix + sharedScope, '{"invalid-json"'],
    [prefix + "__proto__", '{"text":"Unknown scope"}'],
    [draftStoragePrefix("user:another") + channelScope, '{"text":"Another account"}'],
  ]);
  const storage = {
    length: drafts.size,
    key: (index) => [...drafts.keys()][index],
    getItem: (key) => drafts.get(key) ?? null,
  };
  assert.deepEqual([...readSavedDrafts(storage, prefix)].map(([scope, { draft }]) => [scope, draft.text]), [
    [channelScope, "Channel draft"], [threadScope, "Thread draft"],
  ]);
});
