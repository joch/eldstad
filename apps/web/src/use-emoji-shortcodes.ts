import { useEffect, useState } from "react";
import emojiDataUrl from "emoji-picker-element-data/en/emojibase/data.json?url";
import { createEmojiShortcodes, type EmojiShortcodes } from "./emoji-shortcodes";

let catalog: EmojiShortcodes | undefined;
let loading: Promise<EmojiShortcodes> | undefined;

function loadEmojiShortcodes() {
  loading ??= fetch(emojiDataUrl).then((response) => {
    if (!response.ok) throw new Error("Could not load emoji shortcodes");
    return response.json();
  }).then((data) => catalog = createEmojiShortcodes(data)).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export function useEmojiShortcodes(enabled: boolean) {
  const [shortcodes, setShortcodes] = useState(catalog);
  useEffect(() => {
    if (!enabled || shortcodes) return;
    if (catalog) {
      setShortcodes(catalog);
      return;
    }
    let active = true;
    void loadEmojiShortcodes().then((result) => {
      if (active) setShortcodes(result);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [enabled, shortcodes]);
  return shortcodes;
}
