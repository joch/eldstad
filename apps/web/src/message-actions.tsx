import { useId, useLayoutEffect, useRef, useState } from "react";
import { reactionEmojis } from "@eldstad/protocol";
import type { MessageReaction, MessageReactionEmoji } from "@eldstad/protocol";
import { ActionMenu, CopyLinkAction } from "./action-menu";
import { messageForError } from "./api";
import { ChatIcon } from "./chat-icons";

const REACTION_LABELS: Record<MessageReactionEmoji, string> = { "👍": "Thumbs up", "👀": "Eyes", "✅": "Check mark" };
type ReactToMessage = (emoji: MessageReactionEmoji, reacted: boolean) => void;

export function ReactionList({ reactions, disabled, onReaction }: {
  reactions: MessageReaction[]; disabled: boolean; onReaction: ReactToMessage;
}) {
  if (!reactions.length) return null;
  return <div className="reaction-list" role="group" aria-label="Reactions">
    {reactions.map(({ emoji, count, reacted }) => <button key={emoji} type="button" className="reaction-chip"
      aria-label={REACTION_LABELS[emoji] + ", " + count + (count === 1 ? " reaction" : " reactions")}
      aria-pressed={reacted} disabled={disabled} onClick={() => onReaction(emoji, !reacted)}>
      <span aria-hidden="true">{emoji}</span><span>{count}</span>
    </button>)}
  </div>;
}

export function MessageControls({ url, reactions, disabled, unreadDisabled, pinned, pinDisabled,
  onReaction, onMarkUnread, onTogglePin, onReply, replyTrigger, onEdit, onDelete }: {
  url: string; reactions: MessageReaction[]; disabled: boolean; unreadDisabled: boolean; onReaction?: ReactToMessage;
  pinned?: boolean; pinDisabled?: boolean; onTogglePin?: () => void;
  onMarkUnread?: () => void; onReply?: () => void; onEdit?: () => void; onDelete?: () => void;
  replyTrigger?: { id: string; expanded: boolean };
}) {
  return <div className="message-controls">
    {onReaction && <ActionMenu kind="reactions">{(close) => reactionEmojis.map((emoji) => {
      const reacted = reactions.some((entry) => entry.emoji === emoji && entry.reacted);
      return <button key={emoji} type="button" className="message-action" aria-label={REACTION_LABELS[emoji]}
        aria-pressed={reacted} disabled={disabled} onClick={() => {
          onReaction(emoji, !reacted);
          close();
        }}><span aria-hidden="true">{emoji}</span></button>;
    })}</ActionMenu>}
    {onReply && replyTrigger && <button type="button" id={replyTrigger.id} className="message-action" aria-label="Reply in thread"
      title="Reply in thread" aria-expanded={replyTrigger.expanded} aria-controls={replyTrigger.expanded ? "thread-view" : undefined}
      onClick={onReply}><ChatIcon name="reply" /></button>}
    <ActionMenu kind="message">{(close) => <>
      {onEdit && <button type="button" onClick={() => { close(); onEdit(); }}><ChatIcon name="edit" /> Edit message</button>}
      {onReply && !replyTrigger && <button type="button" onClick={() => { close(); onReply(); }}><ChatIcon name="reply" /> Reply in thread</button>}
      <CopyLinkAction url={url} target="message" />
      {onTogglePin && <button type="button" disabled={pinDisabled} onClick={() => { close(); onTogglePin(); }}>
        <ChatIcon name="pin" /> {pinned ? "Unpin from channel" : "Pin to channel"}
      </button>}
      {onMarkUnread && <button type="button" disabled={unreadDisabled} onClick={() => { close(); onMarkUnread(); }}><ChatIcon name="unread" /> Mark unread</button>}
      {onDelete && <button type="button" className="delete-message-action" aria-haspopup="dialog"
        onClick={() => { close(); onDelete(); }}>
        <ChatIcon name="trash" /> Delete message
      </button>}
    </>}</ActionMenu>
  </div>;
}

export function DeleteMessageDialog({ hasReplies, onCancel, onConfirm }: {
  hasReplies: boolean; onCancel: () => void; onConfirm: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancelButton.current?.focus();
    return () => element?.close();
  }, []);

  async function confirm() {
    if (pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setError("");
    try {
      await onConfirm();
    } catch (failure) {
      setError(messageForError(failure, "Could not delete the message. Try again."));
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  }

  return <dialog className="delete-message-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={(event) => {
      event.preventDefault();
      if (!pending.current) onCancel();
    }} onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
    <form onSubmit={(event) => { event.preventDefault(); void confirm(); }} aria-busy={submitting}>
      <h2 id={titleId}>Delete message?</h2>
      <p id={descriptionId}>
        This removes the message and its attachments for everyone.{hasReplies && " Replies will stay in the thread."}
      </p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="delete-message-buttons">
        <button type="button" className="secondary" ref={cancelButton} aria-disabled={submitting}
          onClick={() => { if (!pending.current) onCancel(); }}>Cancel</button>
        <button type="submit" className="primary" aria-disabled={submitting}>
          {submitting ? "Deleting…" : "Delete message"}
        </button>
      </div>
    </form>
  </dialog>;
}
