import assert from "node:assert/strict";
import { test } from "node:test";
import { acknowledgeDraft, draftConflictChanged, draftText, reconcileDraft, sameDraftText } from "./composer-draft-sync-state.ts";

const old = { text: "Previous draft" };
const local = { text: "A local edit" };
const other = { text: "Updated elsewhere" };
const remote = (revision, content) => ({ scope: "draft", revision, content });

test("a stale offline edit survives even when the other device cleared its draft", () => {
  const pending = { revision: 2, pending: local };
  for (const content of [other, null]) {
    const newer = remote(3, content);
    assert.deepEqual(reconcileDraft(pending, newer), { ...pending, conflict: newer });
  }
  assert.deepEqual(reconcileDraft(pending, remote(3, local)), { revision: 3 });
  assert.equal(reconcileDraft(pending, remote(1, old)), pending);
});

test("a queued clear removes the matching delivery but preserves newer text from another device", () => {
  const pending = { revision: 2, pending: null, cleared: old };
  assert.deepEqual(reconcileDraft(pending, remote(3, old)), { ...pending, revision: 3 });
  assert.deepEqual(reconcileDraft(pending, remote(3, other)), { revision: 3 });
  assert.deepEqual(reconcileDraft(pending, remote(3, null)), { revision: 3 });
});

test("a save response updates the base revision of text typed during that request", () => {
  const sent = { revision: 2, pending: old };
  assert.deepEqual(acknowledgeDraft({ revision: 2, pending: local }, sent, remote(3, old)), { revision: 3, pending: local, cleared: undefined });
  const later = { revision: 4, pending: other };
  assert.equal(acknowledgeDraft(later, sent, remote(3, old)), later);
});

test("draft equality ignores field order in references and leaves transient send state local", () => {
  const text = "**@Nora**";
  const reference = { id: "nora", kind: "user", start: 2, end: 7 };
  const content = draftText({ text, references: [reference], attempt: { body: text }, attachments: [] });
  assert.deepEqual(content, { text, references: [reference] });
  assert.ok(sameDraftText(content, { text, references: [{ start: 2, id: "nora", end: 7, kind: "user" }] }));
  assert.ok(!sameDraftText(content, { text, references: [{ ...reference, id: "another" }] }));
});

test("autosaves are silent while conflict notices render on appearance, update and resolution", () => {
  const sent = { revision: 2, pending: old };
  const typing = { ...sent, pending: local };
  assert.equal(draftConflictChanged(undefined, sent), false);
  assert.equal(draftConflictChanged(sent, acknowledgeDraft(sent, sent, remote(3, old))), false);
  assert.equal(draftConflictChanged(typing, acknowledgeDraft(typing, sent, remote(3, old))), false);

  const conflict = reconcileDraft(typing, remote(3, other));
  const cleared = reconcileDraft(conflict, remote(4, null));
  assert.equal(draftConflictChanged(typing, conflict), true);
  assert.equal(draftConflictChanged(conflict, reconcileDraft(conflict, remote(3, other))), false);
  assert.equal(draftConflictChanged(conflict, cleared), true);
  assert.equal(draftConflictChanged(cleared, { revision: 4 }), true);
});
