import { useState } from "react";
import type { ReactNode } from "react";
import { reactionEmojis } from "@eldstad/protocol";
import type { MessageReaction, MessageReactionEmoji, SetReactionInput } from "@eldstad/protocol";
import { EmojiPickerDialog, type EmojiChoice } from "./emoji-picker-dialog";

const quickLabels: Record<string, string> = { "👍": "Thumbs up", "👀": "Eyes", "✅": "Check mark" };

export function reactionEmojiLabel(emoji: MessageReactionEmoji) {
  return quickLabels[emoji] ?? emoji;
}

export type MessageReactionOptions = {
  disabled: boolean;
  reactions: MessageReaction[];
  canUseCustomEmoji: boolean;
  onReaction: (input: SetReactionInput) => void;
};

export function MessageReactionPicker({ disabled, reactions, canUseCustomEmoji, onReaction, children }: MessageReactionOptions & {
  children: (open: boolean, openPicker: (opener: HTMLElement) => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const hasReacted = (choice: EmojiChoice) => reactions.some((entry) => entry.reacted && ("emoji" in choice
    ? entry.emoji === choice.emoji : entry.customEmoji?.id === choice.customEmojiId));

  return <>
    {children(open, (opener) => {
      if (disabled) return;
      opener.focus({ preventScroll: true });
      setOpen(true);
    })}
    {open && <EmojiPickerDialog title="Add reaction" closeLabel="Close reaction picker" canUseCustomEmoji={canUseCustomEmoji}
      onClose={() => setOpen(false)} onSelect={(choice) => {
        setOpen(false);
        onReaction({ ...choice, reacted: !hasReacted(choice) });
      }}>
      {(select) => <div className="reaction-picker-quick" role="group" aria-label="Quick reactions">
        <span aria-hidden="true">Quick reactions</span>
        {reactionEmojis.map((emoji) => <button key={emoji} type="button" className="message-action"
          aria-label={reactionEmojiLabel(emoji)} aria-pressed={hasReacted({ emoji })} onClick={() => select({ emoji })}>
          <span aria-hidden="true">{emoji}</span>
        </button>)}
      </div>}
    </EmojiPickerDialog>}
  </>;
}
