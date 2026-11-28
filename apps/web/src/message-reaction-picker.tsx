import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { reactionEmojis } from "@eldstad/protocol";
import type { MessageReaction, MessageReactionEmoji } from "@eldstad/protocol";
import emojiDataUrl from "emoji-picker-element-data/en/emojibase/data.json?url";
import { ChatIcon } from "./chat-icons";

const quickLabels: Record<string, string> = { "👍": "Thumbs up", "👀": "Eyes", "✅": "Check mark" };

export function reactionEmojiLabel(emoji: MessageReactionEmoji) {
  return quickLabels[emoji] ?? emoji;
}

function EmojiPicker({ onSelect }: { onSelect: (emoji: MessageReactionEmoji) => void }) {
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const select = useEffectEvent(onSelect);

  useEffect(() => {
    const host = container.current;
    const lifetime = new AbortController();
    void import("emoji-picker-element/picker.js").then(({ default: Picker }) => {
      if (!host || lifetime.signal.aborted) return;
      const picker = new Picker({ dataSource: emojiDataUrl });
      picker.addEventListener("emoji-click", ({ detail }) => {
        if (detail.unicode) select(detail.unicode);
      }, { signal: lifetime.signal });
      host.append(picker);
      setStatus("ready");
    }).catch(() => {
      if (!lifetime.signal.aborted) setStatus("error");
    });
    return () => {
      lifetime.abort();
      host?.replaceChildren();
    };
  }, []);

  return <div className="reaction-picker-catalog">
    <div className="reaction-picker-mount" ref={container} />
    {status === "loading" && <p role="status">Loading emoji…</p>}
    {status === "error" && <p role="alert">Could not load emoji.</p>}
  </div>;
}

function ReactionPickerDialog({ reactions, onClose, onSelect }: {
  reactions: MessageReaction[]; onClose: () => void; onSelect: (emoji: MessageReactionEmoji, reacted: boolean) => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const hasReacted = (emoji: MessageReactionEmoji) => reactions.some((entry) => entry.emoji === emoji && entry.reacted);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function select(emoji: MessageReactionEmoji) {
    dialog.current?.close();
    onClose();
    onSelect(emoji, !hasReacted(emoji));
  }

  return <dialog className="message-reactions-dialog reaction-picker-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="message-reactions-sheet">
      <header className="message-reactions-header">
        <h2 id={titleId}>Add reaction</h2>
        <button type="button" className="icon-button" autoFocus aria-label="Close reaction picker" onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      <div className="reaction-picker-quick" role="group" aria-label="Quick reactions">
        <span aria-hidden="true">Quick reactions</span>
        {reactionEmojis.map((emoji) => <button key={emoji} type="button" className="message-action"
          aria-label={reactionEmojiLabel(emoji)} aria-pressed={hasReacted(emoji)} onClick={() => select(emoji)}>
          <span aria-hidden="true">{emoji}</span>
        </button>)}
      </div>
      <EmojiPicker onSelect={select} />
    </div>
  </dialog>;
}

export function MessageReactionPicker({ disabled, reactions, onReaction }: {
  disabled: boolean; reactions: MessageReaction[]; onReaction: (emoji: MessageReactionEmoji, reacted: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  return <>
    <button type="button" className="message-action" ref={trigger} aria-label="Add reaction" title="Add reaction"
      aria-haspopup="dialog" aria-disabled={disabled} onClick={() => {
        if (disabled) return;
        trigger.current?.focus({ preventScroll: true });
        setOpen(true);
      }}><ChatIcon name="smile" /></button>
    {open && <ReactionPickerDialog reactions={reactions} onClose={() => setOpen(false)} onSelect={onReaction} />}
  </>;
}
