import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { reactionEmojis } from "@eldstad/protocol";
import type { MessageReaction, MessageReactionEmoji } from "@eldstad/protocol";
import { messageForError } from "./api";
import { ChatIcon } from "./chat-icons";

const REACTION_LABELS: Record<MessageReactionEmoji, string> = { "👍": "Thumbs up", "👀": "Eyes", "✅": "Check mark" };
type ReactToMessage = (emoji: MessageReactionEmoji, reacted: boolean) => void;

function ActionMenu({ kind, children, onClose }: {
  kind: "reactions" | "message"; children: (close: () => void) => ReactNode; onClose?: () => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const reactions = kind === "reactions";

  function close(returnFocus = false) {
    if (details.current) details.current.open = false;
    setOpen(false);
    if (returnFocus) summary.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const trigger = summary.current;
    const menu = panel.current;
    if (!open || !trigger || !menu) return;

    function position() {
      if (!trigger || !menu) return;
      const { top, right, bottom } = trigger.getBoundingClientRect();
      const { width, height } = menu.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(right - width, window.innerWidth - width - 8)) + "px";
      menu.style.top = (bottom + height + 12 <= window.innerHeight ? bottom + 4 : Math.max(8, top - height - 4)) + "px";
    }

    function closeOnOutsideClick(event: PointerEvent) {
      if (event.target instanceof Node && !details.current?.contains(event.target)) close();
    }

    function closeOnScroll(event: Event) {
      if (event.target instanceof Node && !menu?.contains(event.target)) close();
    }

    position();
    const resize = new ResizeObserver(position);
    resize.observe(menu);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", closeOnScroll, true);
    document.addEventListener("pointerdown", closeOnOutsideClick, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", closeOnScroll, true);
      document.removeEventListener("pointerdown", closeOnOutsideClick, true);
    };
  }, [open]);

  return (
    <details className={reactions ? "reaction-picker" : "message-menu"} ref={details}
      onToggle={({ currentTarget }) => {
        setOpen(currentTarget.open);
        if (!currentTarget.open) onClose?.();
      }} onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        close(true);
      }}>
      <summary className="message-action" aria-label={reactions ? "Add reaction" : "Message actions"} ref={summary}>
        <ChatIcon name={reactions ? "smile" : "more"} />
      </summary>
      {open && <div className={reactions ? "reaction-options" : "message-menu-items"} ref={panel}
        role="group" aria-label={reactions ? "Quick reactions" : "Message actions"}>
        {children(() => close(true))}
      </div>}
    </details>
  );
}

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

export function MessageControls({ url, reactions, disabled, unreadDisabled, onReaction, onMarkUnread, onReply, onEdit, onDelete }: {
  url: string; reactions: MessageReaction[]; disabled: boolean; unreadDisabled: boolean; onReaction?: ReactToMessage;
  onMarkUnread?: () => void; onReply?: () => void; onEdit?: () => void; onDelete?: () => void;
}) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "manual">();
  const copyField = useRef<HTMLInputElement>(null);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("manual");
      requestAnimationFrame(() => {
        copyField.current?.focus();
        copyField.current?.select();
      });
    }
  }

  return <div className="message-controls">
    {onReaction && <ActionMenu kind="reactions">{(close) => reactionEmojis.map((emoji) => {
      const reacted = reactions.some((entry) => entry.emoji === emoji && entry.reacted);
      return <button key={emoji} type="button" className="message-action" aria-label={REACTION_LABELS[emoji]}
        aria-pressed={reacted} disabled={disabled} onClick={() => {
          onReaction(emoji, !reacted);
          close();
        }}><span aria-hidden="true">{emoji}</span></button>;
    })}</ActionMenu>}
    <ActionMenu kind="message" onClose={() => setCopyStatus(undefined)}>{(close) => <>
      {onEdit && <button type="button" onClick={() => { close(); onEdit(); }}><ChatIcon name="edit" /> Edit message</button>}
      {onReply && <button type="button" onClick={() => { close(); onReply(); }}><ChatIcon name="reply" /> Reply in thread</button>}
      <button type="button" onClick={() => void copyLink()}><ChatIcon name="link" /> {copyStatus === "copied" ? "Link copied" : "Copy link"}</button>
      {copyStatus === "copied" && <span className="sr-only" role="status">Message link copied.</span>}
      {copyStatus === "manual" && <input ref={copyField} type="url" aria-label="Message link" value={url} readOnly />}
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
