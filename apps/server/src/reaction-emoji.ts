import unicodeEmoji from "@unicode/unicode-18.0.0/Sequence_Property/RGI_Emoji/index.mjs";

const emojiBySequence = new Map<string, string>();
for (const emoji of unicodeEmoji) {
  emojiBySequence.set(emoji, emoji);
  // Group forms such as ❤ and 1⃣ with their fully qualified emoji presentation.
  emojiBySequence.set(emoji.replaceAll("\uFE0F", ""), emoji);
}

export function normalizeReactionEmoji(emoji: string): string | undefined {
  return emojiBySequence.get(emoji);
}
