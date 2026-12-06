import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatAuthor, ChatPerson, MessageReaction, MessageReactionEmoji, MessageReactionPeople, SetReactionInput, WorkspaceEmoji } from "@eldstad/protocol";
import { ActionMenu, CopyLinkAction } from "./action-menu";
import { messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { WorkspaceEmojiImage, workspaceEmojiLabel } from "./workspace-emoji-image";
import { MessageReactionPicker, reactionEmojiLabel, type MessageReactionOptions } from "./message-reaction-picker";
import "./message-reactions.css";

type ReactToMessage = (input: SetReactionInput) => void;
type LoadReactionPeople = (signal?: AbortSignal) => Promise<MessageReactionPeople[]>;
type ReactionAnchor = { emoji: MessageReactionEmoji; element: HTMLButtonElement };

type ReactionDisplay = { emoji: MessageReactionEmoji; customEmoji?: WorkspaceEmoji };

function reactionName({ emoji, customEmoji }: ReactionDisplay) {
  return customEmoji ? workspaceEmojiLabel(customEmoji.name) : reactionEmojiLabel(emoji);
}

function reactionLabel(reaction: ReactionDisplay, count: number) {
  return `${reactionName(reaction)}, ${count} ${count === 1 ? "reaction" : "reactions"}`;
}

function ReactionGlyph({ emoji, customEmoji }: ReactionDisplay) {
  return customEmoji ? <WorkspaceEmojiImage id={customEmoji.id} /> : <span aria-hidden="true">{emoji}</span>;
}

function ReactionPreview({ id, anchor, people, onEnter, onLeave }: {
  id: string; anchor: HTMLElement; people: ChatPerson[]; onEnter: () => void; onLeave: () => void;
}) {
  const preview = useRef<HTMLDivElement>(null);
  const names = people.slice(0, 3).map(({ name }) => name);
  const others = people.length - names.length;

  useLayoutEffect(() => {
    const element = preview.current;
    if (!element) return;

    function place() {
      if (!element) return;
      const { left, right, top, bottom } = anchor.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const { offsetWidth, offsetHeight } = element;
      const centered = (left + right - offsetWidth) / 2;
      const above = top - offsetHeight - 6;
      element.style.visibility = bottom <= 0 || top >= clientHeight ? "hidden" : "visible";
      element.style.left = `${Math.max(8, Math.min(centered, clientWidth - offsetWidth - 8))}px`;
      element.style.top = `${above >= 8 ? above : bottom + 6}px`;
    }

    place();
    const resize = new ResizeObserver(place);
    resize.observe(element);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor]);

  const description = others ? `${names.join(", ")} and ${others} more`
    : new Intl.ListFormat("en").format(names);
  return createPortal(<div id={id} ref={preview} className="reaction-preview" role="tooltip"
    onPointerEnter={onEnter} onPointerLeave={onLeave}>{description}</div>,
    anchor.closest("dialog[open]") ?? document.body);
}

export function ReactionList({ reactions, disabled, onReaction, loadPeople }: {
  reactions: MessageReaction[]; disabled: boolean;
  onReaction: ReactToMessage; loadPeople?: LoadReactionPeople;
}) {
  const previewId = useId();
  const [hovered, setHovered] = useState<ReactionAnchor>();
  const [focused, setFocused] = useState<ReactionAnchor>();
  const [lookup, setLookup] = useState<{ anchor: ReactionAnchor; version: string; people: ChatPerson[] }>();
  const leaveTimer = useRef<number>(undefined);
  const canPreview = Boolean(loadPeople) && !disabled;
  const anchor = canPreview ? hovered ?? focused : undefined;
  const reaction = anchor && reactions.find(({ emoji }) => emoji === anchor.emoji);
  const version = reaction ? `${reaction.emoji}-${reaction.count}-${reaction.reacted}` : undefined;
  const people = lookup && lookup.anchor === anchor && lookup.version === version ? lookup.people : undefined;
  const readPeople = useEffectEvent((signal: AbortSignal) => loadPeople?.(signal));

  useEffect(() => {
    if (!anchor || !version) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void readPeople(AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]))?.then((groups) => {
        if (controller.signal.aborted) return;
        const people = groups.find(({ emoji }) => emoji === anchor.emoji)?.people ?? [];
        setLookup({ anchor, version, people });
      }).catch(() => { /* The full dialog provides an error state and retry. */ });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [anchor, version]);

  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const previewOpen = Boolean(people?.length);
  useEffect(() => {
    if (!previewOpen) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      event.stopPropagation();
      setHovered(undefined);
      setFocused(undefined);
    }
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [previewOpen]);

  function finishHover() {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setHovered(undefined), 140);
  }

  return <div className="reaction-list" role="group" aria-label="Reactions">
    {reactions.map(({ emoji, count, reacted, customEmoji }) => <button key={emoji} type="button" className="reaction-chip"
      aria-label={reactionLabel({ emoji, customEmoji }, count)} aria-describedby={previewOpen && anchor?.emoji === emoji ? previewId : undefined}
      onPointerEnter={({ currentTarget, pointerType }) => {
        if (!canPreview || pointerType !== "mouse") return;
        window.clearTimeout(leaveTimer.current);
        setHovered({ emoji, element: currentTarget });
      }}
      onPointerLeave={({ pointerType }) => { if (pointerType === "mouse") finishHover(); }}
      onFocus={({ currentTarget }) => {
        if (canPreview && currentTarget.matches(":focus-visible")) setFocused({ emoji, element: currentTarget });
      }}
      onBlur={() => setFocused(undefined)}
      aria-pressed={reacted} disabled={disabled || (customEmoji?.retired === true && !reacted)}
      onClick={() => onReaction(customEmoji ? { customEmojiId: customEmoji.id, reacted: !reacted } : { emoji, reacted: !reacted })}>
      <ReactionGlyph emoji={emoji} customEmoji={customEmoji} /><span>{count}</span>
    </button>)}
    {previewOpen && people && anchor && <ReactionPreview id={previewId} anchor={anchor.element} people={people}
      onEnter={() => window.clearTimeout(leaveTimer.current)} onLeave={finishHover} />}
  </div>;
}

export function MessageControls({ url, unreadDisabled, pinned, pinDisabled, saved, saveDisabled,
  onMarkUnread, onTogglePin, onToggleSave, reactionPicker, reply, onEdit, onDelete, onReport, onViewReactions, onAskAgent }: {
  url: string; unreadDisabled: boolean;
  pinned?: boolean; pinDisabled?: boolean; onTogglePin?: () => void;
  saved?: boolean; saveDisabled?: boolean; onToggleSave?: () => void;
  onMarkUnread?: () => void; onEdit?: () => void; onDelete?: () => void;
  onViewReactions?: (opener: HTMLElement) => void;
  onReport?: (opener: HTMLElement) => void;
  onAskAgent?: () => void;
  reactionPicker?: MessageReactionOptions;
  reply?: { id: string; expanded: boolean; onOpen: () => void };
}) {
  const menuTrigger = useRef<HTMLElement>(null);
  function renderControls(open = false, openPicker?: (opener: HTMLElement) => void) {
    return <div className="message-controls">
      {openPicker && <button type="button" className="message-action reaction-picker-trigger" aria-label="Add reaction" title="Add reaction"
        aria-haspopup="dialog" aria-expanded={open} aria-disabled={reactionPicker?.disabled}
        onClick={({ currentTarget }) => openPicker(currentTarget)}><ChatIcon name="smile" /></button>}
      {reply && <button type="button" id={reply.id} className="message-action" aria-label="Reply in thread"
        title="Reply in thread" aria-expanded={reply.expanded} aria-controls={reply.expanded ? "thread-view" : undefined}
        onClick={reply.onOpen}><ChatIcon name="reply" /></button>}
      <ActionMenu kind="message" openerRef={menuTrigger}>{(close) => <>
        {openPicker && <button type="button" className="message-reaction-menu-item" aria-haspopup="dialog" disabled={reactionPicker?.disabled}
          onClick={() => {
            close();
            if (menuTrigger.current) openPicker(menuTrigger.current);
          }}><ChatIcon name="smile" /> Add reaction</button>}
        {onEdit && <button type="button" onClick={() => { close(); onEdit(); }}><ChatIcon name="edit" /> Edit message</button>}
        {onAskAgent && <button type="button" onClick={() => { close(); onAskAgent(); }}><ChatIcon name="sparkles" /> Ask Agent</button>}
        <CopyLinkAction url={url} target="message" />
        {onToggleSave && <button type="button" disabled={saveDisabled} onClick={() => { close(); onToggleSave(); }}>
          <ChatIcon name="bookmark" /> {saved ? "Remove from Saved" : "Save for later"}
        </button>}
        {onViewReactions && <button type="button" aria-haspopup="dialog" onClick={() => {
          close();
          if (menuTrigger.current) onViewReactions(menuTrigger.current);
        }}><ChatIcon name="people" /> View reactions</button>}
        {onTogglePin && <button type="button" disabled={pinDisabled} onClick={() => { close(); onTogglePin(); }}>
          <ChatIcon name="pin" /> {pinned ? "Unpin from channel" : "Pin to channel"}
        </button>}
        {onMarkUnread && <button type="button" disabled={unreadDisabled} onClick={() => { close(); onMarkUnread(); }}><ChatIcon name="unread" /> Mark unread</button>}
        {onReport && <button type="button" aria-haspopup="dialog" onClick={() => {
          close();
          if (menuTrigger.current) onReport(menuTrigger.current);
        }}><ChatIcon name="info" /> Report message</button>}
        {onDelete && <button type="button" className="delete-message-action" aria-haspopup="dialog"
          onClick={() => { close(); onDelete(); }}>
          <ChatIcon name="trash" /> Delete message
        </button>}
      </>}</ActionMenu>
    </div>;
  }

  return reactionPicker
    ? <MessageReactionPicker {...reactionPicker}>{renderControls}</MessageReactionPicker>
    : renderControls();
}

export function MessageReactionsDialog({ opener, loadPeople, onClose, onOpenProfile }: {
  opener: HTMLElement; loadPeople: LoadReactionPeople; onClose: () => void;
  onOpenProfile: (person: ChatAuthor, opener: HTMLElement) => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [lookup, setLookup] = useState<{ groups: MessageReactionPeople[] } | { error: string }>();
  const [emoji, setEmoji] = useState<MessageReactionEmoji>();
  const groups = lookup && "groups" in lookup ? lookup.groups : [];
  const selected = groups.find((group) => group.emoji === emoji) ?? groups[0];

  useLayoutEffect(() => {
    const element = dialog.current;
    opener.focus({ preventScroll: true });
    element?.showModal();
    return () => element?.close();
  }, [opener]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    void loadPeople(signal).then((groups) => {
      if (!controller.signal.aborted) setLookup({ groups: groups.filter(({ people }) => people.length > 0) });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLookup({ error: messageForError(error, "Could not load reactions.") });
    });
    return () => controller.abort();
  }, [attempt, loadPeople]);

  return <dialog className="message-reactions-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="message-reactions-sheet">
      <header className="message-reactions-header">
        <h2 id={titleId}>Reactions</h2>
        <button type="button" className="icon-button" autoFocus aria-label="Close reactions" onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      {groups.length > 0 && <div className="message-reactions-filters" role="group" aria-label="Filter by reaction">
        {groups.map((group) => <button key={group.emoji} type="button"
          aria-label={reactionLabel(group, group.people.length)} aria-pressed={selected?.emoji === group.emoji} onClick={() => setEmoji(group.emoji)}>
          <ReactionGlyph emoji={group.emoji} customEmoji={group.customEmoji} /> {group.people.length}
        </button>)}
      </div>}
      <div className="message-reactions-content">
        {!lookup && <p role="status">Loading reactions…</p>}
        {lookup && "error" in lookup && <div className="message-reactions-error">
          <p role="alert">{lookup.error}</p>
          <button type="button" className="text-button" onClick={() => {
            setLookup(undefined);
            setAttempt((previous) => previous + 1);
          }}>Try again</button>
        </div>}
        {lookup && "groups" in lookup && !selected && <p>No reactions yet.</p>}
        {selected && <ul className="message-reactions-roster" aria-label={reactionName(selected)}>
          {selected.people.map((person) => <li key={`${person.kind ?? "person"}:${person.id}`}>
            <button type="button" aria-haspopup="dialog"
              onClick={({ currentTarget }) => onOpenProfile(person, currentTarget)}>
              <Avatar name={person.name} avatarId={person.avatarId} kind={person.kind} />
              <span>{person.name}</span>
            </button>
          </li>)}
        </ul>}
      </div>
    </div>
  </dialog>;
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
