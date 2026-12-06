import assert from "node:assert/strict";
import test from "node:test";
import catalog from "emoji-picker-element-data/en/emojibase/data.json" with { type: "json" };
import { createEmojiShortcodes, emojiTokenAt, replaceEmojiShortcodes, suggestEmoji } from "./emoji-shortcodes.ts";

const shortcodes = createEmojiShortcodes(catalog);

test("standard emoji shortcodes come from the reaction catalog and include the laugh alias", () => {
  assert.deepEqual(suggestEmoji(shortcodes, "LAU")[0], { kind: "emoji", id: "laugh", name: ":laugh:", glyph: "😆" });
  assert.equal(replaceEmojiShortcodes("(:laugh:) :laughing::smile: :+1: :LAUGH: :not_an_emoji:", shortcodes),
    "(😆) 😆😄 👍 😆 :not_an_emoji:");
  assert.deepEqual(suggestEmoji(shortcodes, "not_an_emoji"), []);
});

test("emoji suggestions replace the shortcode around the caret without swallowing punctuation", () => {
  assert.deepEqual(emojiTokenAt("Hi **:laugh:**", 9), { kind: "emoji", start: 5, end: 12, query: "lau" });
  assert.deepEqual(emojiTokenAt("Hi :lau!", 7), { kind: "emoji", start: 3, end: 7, query: "lau" });
  for (const text of ["Hi :laugh:", "`code :lau", "```\n:lau", "URL https://example.test/(:lau", "12:30", "word:lau"]) {
    assert.equal(emojiTokenAt(text, text.length), undefined, text);
  }
});
