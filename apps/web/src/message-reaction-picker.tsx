import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { reactionEmojis } from "@eldstad/protocol";
import type { MessageReaction, MessageReactionEmoji, SetReactionInput } from "@eldstad/protocol";
import emojiDataUrl from "emoji-picker-element-data/en/emojibase/data.json?url";
import { api, workspaceEmojiUrl } from "./api";
import { ChatIcon } from "./chat-icons";

const quickLabels: Record<string, string> = { "👍": "Thumbs up", "👀": "Eyes", "✅": "Check mark" };

export function reactionEmojiLabel(emoji: MessageReactionEmoji) {
  return quickLabels[emoji] ?? emoji;
}

type EmojiChoice = { emoji: MessageReactionEmoji } | { customEmojiId: string };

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

function ReactionPickerDialog({ reactions, canUseCustomEmoji, onClose, onSelect }: {
  reactions: MessageReaction[]; canUseCustomEmoji: boolean; onClose: () => void; onSelect: (input: SetReactionInput) => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const hasReacted = (choice: EmojiChoice) => reactions.some((entry) => entry.reacted && ("emoji" in choice
    ? entry.emoji === choice.emoji : entry.customEmoji?.id === choice.customEmojiId));

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function select(choice: EmojiChoice) {
    dialog.current?.close();
    onClose();
    onSelect({ ...choice, reacted: !hasReacted(choice) });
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
          aria-label={reactionEmojiLabel(emoji)} aria-pressed={hasReacted({ emoji })} onClick={() => select({ emoji })}>
          <span aria-hidden="true">{emoji}</span>
        </button>)}
      </div>
      <EmojiPicker canUseCustomEmoji={canUseCustomEmoji} onSelect={select} />
    </div>
  </dialog>;
}

export function MessageReactionPicker({ disabled, reactions, canUseCustomEmoji, onReaction }: {
  disabled: boolean; reactions: MessageReaction[]; canUseCustomEmoji: boolean; onReaction: (input: SetReactionInput) => void;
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
    {open && <ReactionPickerDialog reactions={reactions} canUseCustomEmoji={canUseCustomEmoji}
      onClose={() => setOpen(false)} onSelect={onReaction} />}
  </>;
}
