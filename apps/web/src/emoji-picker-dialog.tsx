import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { MessageReactionEmoji } from "@eldstad/protocol";
import emojiDataUrl from "emoji-picker-element-data/en/emojibase/data.json?url";
import { api, workspaceEmojiUrl } from "./api";
import { ChatIcon } from "./chat-icons";
import "./message-reactions.css";

export type EmojiChoice = { emoji: MessageReactionEmoji } | { customEmojiId: string };

function EmojiPicker({ canUseCustomEmoji, onSelect }: { canUseCustomEmoji: boolean; onSelect: (choice: EmojiChoice) => void }) {
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [catalogFailed, setCatalogFailed] = useState(false);
  const select = useEffectEvent(onSelect);

  useEffect(() => {
    const host = container.current;
    const lifetime = new AbortController();
    void import("emoji-picker-element/picker.js").then(({ default: Picker }) => {
      if (!host || lifetime.signal.aborted) return;
      const picker = new Picker({ dataSource: emojiDataUrl });
      const customIds = new Map<string, string>();
      picker.addEventListener("emoji-click", ({ detail }) => {
        if (detail.unicode) select({ emoji: detail.unicode });
        else if (detail.name) {
          const customEmojiId = customIds.get(detail.name);
          if (customEmojiId) select({ customEmojiId });
        }
      }, { signal: lifetime.signal });
      host.append(picker);
      setStatus("ready");
      if (!canUseCustomEmoji) return;
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]);
      void api.workspaceEmoji(signal).then(({ emoji }) => {
        if (signal.aborted) return;
        picker.customEmoji = emoji.map(({ id, name }) => {
          customIds.set(name, id);
          return { name, shortcodes: [name], url: workspaceEmojiUrl(id) };
        });
        setCatalogFailed(false);
      }).catch(() => {
        if (!lifetime.signal.aborted) setCatalogFailed(true);
      });
    }).catch(() => {
      if (!lifetime.signal.aborted) setStatus("error");
    });
    return () => {
      lifetime.abort();
      host?.replaceChildren();
    };
  }, [canUseCustomEmoji]);

  return <>
    <div className="reaction-picker-catalog">
      <div className="reaction-picker-mount" ref={container} />
      {status === "loading" && <p role="status">Loading emoji…</p>}
      {status === "error" && <p role="alert">Could not load emoji.</p>}
    </div>
    {canUseCustomEmoji && catalogFailed && <p className="reaction-picker-notice" role="status">Could not load custom emoji.</p>}
  </>;
}

export function EmojiPickerDialog({ title, closeLabel, canUseCustomEmoji = false, onClose, onSelect, children }: {
  title: string;
  closeLabel: string;
  canUseCustomEmoji?: boolean;
  onClose: () => void;
  onSelect: (choice: EmojiChoice) => void;
  children?: (select: (choice: EmojiChoice) => void) => ReactNode;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }

  function select(choice: EmojiChoice) {
    // Release the modal focus trap before the caller restores composer focus.
    dialog.current?.close();
    onSelect(choice);
  }

  return createPortal(<dialog className="message-reactions-dialog reaction-picker-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onClick={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className="message-reactions-sheet">
      <header className="message-reactions-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-button" autoFocus aria-label={closeLabel} onClick={dismiss}>
          <ChatIcon name="close" />
        </button>
      </header>
      {children?.(select)}
      <EmojiPicker canUseCustomEmoji={canUseCustomEmoji} onSelect={select} />
    </div>
  </dialog>, document.body);
}
