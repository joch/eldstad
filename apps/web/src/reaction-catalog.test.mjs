import assert from "node:assert/strict";
import { test } from "node:test";
import emojiCatalog from "emoji-picker-element-data/en/emojibase/data.json" with { type: "json" };
import { normalizeReactionEmoji } from "../../server/dist/reaction-emoji.js";

test("every emoji offered by the picker round-trips through server validation", () => {
  for (const entry of emojiCatalog) {
    for (const { emoji } of [entry, ...(entry.skins ?? [])]) {
      assert.equal(normalizeReactionEmoji(emoji), emoji, entry.annotation);
    }
  }
});
