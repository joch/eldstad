import { useId, useLayoutEffect, useRef, useState } from "react";
import { reactionEmojis, type ForumTag } from "@eldstad/protocol";
import { ChatIcon } from "./chat-icons";
import { EmojiPickerDialog } from "./emoji-picker-dialog";
import { reactionEmojiLabel } from "./message-reaction-picker";
import { WorkspaceEmojiImage } from "./workspace-emoji-image";
import "./forum-filter-dialog.css";

export type ForumFilterSelection = { tagId?: string; reaction?: string };

export function ForumFilterDialog({ tags, tagId, reaction, anchor, onApply, onClose }: ForumFilterSelection & {
  tags?: ForumTag[];
  anchor: HTMLElement | null;
  onApply: (selection: ForumFilterSelection) => void;
  onClose: () => void;
}) {
  const [selectedTag, setSelectedTag] = useState(tagId);
  const [selectedReaction, setSelectedReaction] = useState(reaction);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const emojiButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  const currentTag = tags && !tags.some((tag) => tag.id === selectedTag) ? undefined : selectedTag;
  const extraReaction = selectedReaction && !reactionEmojis.some((emoji) => emoji === selectedReaction) ? selectedReaction : undefined;
  const customId = extraReaction?.startsWith("custom:") ? extraReaction.slice("custom:".length) : undefined;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    const viewport = window.visualViewport;

    function position() {
      if (!element || !anchor?.isConnected) return;
      const { bottom, right } = anchor.getBoundingClientRect();
      const margin = 12;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? window.innerWidth;
      const height = viewport?.height ?? window.innerHeight;
      const dialogWidth = element.offsetWidth;
      const x = Math.max(left + margin, Math.min(right - dialogWidth, left + width - dialogWidth - margin));
      const y = Math.max(top + margin, Math.min(bottom + 8, top + height - 250));
      element.style.setProperty("--forum-filter-left", `${x}px`);
      element.style.setProperty("--forum-filter-top", `${y}px`);
    }

    position();
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    return () => {
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      element.close();
    };
  }, [anchor]);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }

  function closeEmojiPicker() {
    setEmojiPickerOpen(false);
    emojiButton.current?.focus({ preventScroll: true });
  }

  return <>
    <dialog className="forum-filter-dialog" ref={dialog} aria-labelledby={id + "-title"}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
      <form className="forum-filter-form" onSubmit={(event) => {
        event.preventDefault();
        dialog.current?.close();
        onApply({ tagId: currentTag, reaction: selectedReaction });
      }}>
        <header className="forum-filter-header">
          <h2 id={id + "-title"}>Filters</h2>
          <button type="button" className="icon-button" aria-label="Close filters" autoFocus onClick={dismiss}><ChatIcon name="close" /></button>
        </header>
        <div className="forum-filter-choices">
          {tags && tags.length > 0 && <fieldset>
            <legend>Tag</legend>
            <div className="forum-filter-options">
              <label className="forum-filter-option">
                <input className="sr-only" type="radio" name={id + "-tag"} checked={currentTag === undefined} onChange={() => setSelectedTag(undefined)} />
                Any tag
              </label>
              {tags.map((tag) => <label key={tag.id} className="forum-filter-option">
                <input className="sr-only" type="radio" name={id + "-tag"} checked={currentTag === tag.id} onChange={() => setSelectedTag(tag.id)} />
                {tag.name}
              </label>)}
            </div>
          </fieldset>}
          <fieldset>
            <legend>Reaction</legend>
            <div className="forum-filter-options">
              <label className="forum-filter-option">
                <input className="sr-only" type="radio" name={id + "-reaction"} checked={selectedReaction === undefined} onChange={() => setSelectedReaction(undefined)} />
                Any reaction
              </label>
              {reactionEmojis.map((emoji) => <label key={emoji} className="forum-filter-option forum-filter-emoji" title={reactionEmojiLabel(emoji)}>
                <input className="sr-only" type="radio" name={id + "-reaction"} aria-label={reactionEmojiLabel(emoji)}
                  checked={selectedReaction === emoji} onChange={() => setSelectedReaction(emoji)} />
                <span aria-hidden="true">{emoji}</span>
              </label>)}
              {extraReaction && <label className="forum-filter-option forum-filter-emoji">
                <input className="sr-only" type="radio" name={id + "-reaction"} aria-label={customId ? "Workspace emoji" : reactionEmojiLabel(extraReaction)}
                  checked={selectedReaction === extraReaction} onChange={() => setSelectedReaction(extraReaction)} />
                {customId ? <WorkspaceEmojiImage id={customId} /> : <span aria-hidden="true">{extraReaction}</span>}
              </label>}
              <button type="button" className="forum-filter-option forum-filter-emoji" ref={emojiButton} aria-label="Choose another emoji"
                aria-haspopup="dialog" title="Choose another emoji" onClick={() => setEmojiPickerOpen(true)}><ChatIcon name="smile" /></button>
            </div>
          </fieldset>
        </div>
        <footer className="forum-filter-footer">
          <button type="button" className="secondary" onClick={dismiss}>Cancel</button>
          <button type="submit" className="primary">Apply filters</button>
        </footer>
      </form>
    </dialog>
    {emojiPickerOpen && <EmojiPickerDialog title="Filter by reaction" closeLabel="Close emoji picker" canUseCustomEmoji
      onClose={closeEmojiPicker} onSelect={(choice) => {
        setSelectedReaction("emoji" in choice ? choice.emoji : `custom:${choice.customEmojiId}`);
        closeEmojiPicker();
      }} />}
  </>;
}
