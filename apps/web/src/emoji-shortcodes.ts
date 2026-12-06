import { httpLinkSpans, isCodeAtEnd } from "@eldstad/protocol";

type CatalogEmoji = { emoji: string; shortcodes?: readonly string[] };
export type EmojiShortcodes = ReadonlyMap<string, string>;
export type EmojiOption = { kind: "emoji"; id: string; name: string; glyph: string };

const shortcode = /:([a-z0-9_+-]+):/gi;
const emojiQuery = /(^|[\s([{])(\*{0,3}):([a-z0-9_+-]+)$/i;
const emojiSuffix = /^[a-z0-9_+-]*:?/i;

export function createEmojiShortcodes(catalog: readonly CatalogEmoji[]): EmojiShortcodes {
  const aliases = new Map<string, string>();
  for (const { emoji, shortcodes = [] } of catalog) {
    for (const name of shortcodes) {
      const key = name.toLowerCase();
      if (!aliases.has(key)) aliases.set(key, emoji);
    }
  }
  const laughing = aliases.get("laughing");
  if (laughing && !aliases.has("laugh")) aliases.set("laugh", laughing);
  return new Map([...aliases].sort(([left], [right]) => left.localeCompare(right, "en")));
}

export function suggestEmoji(shortcodes: EmojiShortcodes, query: string): EmojiOption[] {
  const prefix = query.toLowerCase();
  const options: EmojiOption[] = [];
  for (const [id, glyph] of shortcodes) {
    if (!id.startsWith(prefix)) continue;
    options.push({ kind: "emoji", id, name: `:${id}:`, glyph });
    if (options.length === 8) break;
  }
  return options;
}

export function hasEmojiShortcode(text: string) {
  return text.search(shortcode) !== -1;
}

export function replaceEmojiShortcodes(text: string, shortcodes: EmojiShortcodes) {
  return text.replace(shortcode, (literal, name: string) => shortcodes.get(name.toLowerCase()) ?? literal);
}

export function emojiTokenAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  const match = emojiQuery.exec(before);
  if (!match || isCodeAtEnd(before)) return;
  const [, boundary, emphasis, query] = match;
  const start = match.index + boundary.length + emphasis.length;
  const end = caret + (emojiSuffix.exec(text.slice(caret))?.[0].length ?? 0);
  if (httpLinkSpans(text).some((link) => link.start < end && link.end > start)) return;
  return { kind: "emoji" as const, start, end, query };
}
