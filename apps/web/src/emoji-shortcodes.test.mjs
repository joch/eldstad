import assert from "node:assert/strict";
import test from "node:test";
import catalog from "emoji-picker-element-data/en/emojibase/data.json" with { type: "json" };
import { createEmojiShortcodes, emojiTokenAt, replaceEmojiShortcodes, suggestEmoji } from "./emoji-shortcodes.ts";

const shortcodes = createEmojiShortcodes(catalog);

test("every shortcode in the default reaction catalog resolves to its emoji", () => {
  for (const { emoji, shortcodes: aliases = [] } of catalog) {
    for (const name of aliases) {
      assert.equal(replaceEmojiShortcodes(`:${name}:`, shortcodes), emoji, name);
    }
  }
});

test("emoji suggestions and rendering use the default aliases", () => {
  assert.deepEqual(suggestEmoji(shortcodes, "LAU"), [
    { kind: "emoji", id: "laughing", name: ":laughing:", glyph: "😆" },
  ]);
  assert.equal(replaceEmojiShortcodes("(:laughing:) :smile: :+1: :LAUGHING: :laugh: :not_an_emoji:", shortcodes),
    "(😆) 😄 👍 😆 :laugh: :not_an_emoji:");
  assert.deepEqual(suggestEmoji(shortcodes, "not_an_emoji"), []);
});

test("emoji suggestions replace the shortcode around the caret without swallowing punctuation", () => {
  assert.deepEqual(emojiTokenAt("Hi **:laugh:**", 9), { kind: "emoji", start: 5, end: 12, query: "lau" });
  assert.deepEqual(emojiTokenAt("Hi :lau!", 7), { kind: "emoji", start: 3, end: 7, query: "lau" });
  for (const text of ["Hi :laugh:", "`code :lau", "```\n:lau", "URL https://example.test/(:lau", "12:30", "word:lau"]) {
    assert.equal(emojiTokenAt(text, text.length), undefined, text);
  }
});
