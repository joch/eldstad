import { useId, useLayoutEffect, useRef } from "react";
import type { ClipboardEvent, FormEvent } from "react";
import { forumPostTitleMaxLength } from "@eldstad/protocol";
import type { ForumTag, MessageReference, SyncedComposerDraft } from "@eldstad/protocol";
import { AttachmentPicker, DraftAttachments } from "./attachments";
import { ChatIcon } from "./chat-icons";
import type { ChatRoute } from "./chat-navigation";
import { canSendDraft } from "./composer-attachments";
import type { Draft } from "./composer-attachments";
import { ConversationTyping, useTypingPublisher, type ComposerTyping } from "./conversation-typing";
import { ForumTagOptions } from "./forum-tags";
import { ReferenceTextarea } from "./reference-textarea";

export function DraftMarker() {
  return <span className="conversation-draft-marker"><ChatIcon name="edit" /> Draft</span>;
}

export function Composer({ label, describedBy, placeholder, draft, allowAttachments, channelId, onChange, onSend, onAdd, onRemove, onRetry,
  onSessionExpired, personalAgent, focusAtEnd, draftNotice, conflict, onResolveDraft, typing, onPostTitleChange, postTags, reply = false }: {
  label: string;
  describedBy?: string;
  placeholder: string;
  draft: Draft;
  allowAttachments: boolean;
  channelId?: string;
  onChange: (text: string, references: MessageReference[]) => void;
  onSend: () => void;
  onAdd: (files: File[]) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onSessionExpired: () => void;
  personalAgent?: { name: string; onSelect: () => void };
  focusAtEnd?: boolean | ChatRoute;
  draftNotice?: string;
  conflict?: SyncedComposerDraft;
  onResolveDraft: (useOtherDevice: boolean) => void;
  typing?: ComposerTyping;
  onPostTitleChange?: (title: string) => void;
  postTags?: { available: ForumTag[]; onChange: (tagIds: string[]) => void };
  reply?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const forumPost = Boolean(onPostTitleChange);
  const publisher = useTypingPublisher(typing);
  const sendLabel = forumPost ? "Publish post" : reply ? "Send reply" : "Send message";
  const locked = Boolean(draft.attempt || draft.sending);
  const ready = canSendDraft(draft, allowAttachments) && (!forumPost || Boolean(draft.title?.trim()));
  const error = draft.error ?? draft.selectionError ??
    (!allowAttachments && draft.attachments.length && !draft.attempt ? "Attachments aren’t available in shared channels." : undefined);

  useLayoutEffect(() => {
    if (forumPost && !focusAtEnd) titleField.current?.focus({ preventScroll: true });
  }, [forumPost, focusAtEnd]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (ready) {
      publisher.current?.stop();
      onSend();
    }
  }

  function paste(event: ClipboardEvent<HTMLFormElement>) {
    if (locked || !allowAttachments || !(event.target instanceof HTMLTextAreaElement)) return;
    const images = Array.from(event.clipboardData.files).filter(({ type }) => type.startsWith("image/"));
    if (!images.length) return;
    event.preventDefault();
    onAdd(images);
  }

  return (
    <form id={forumPost ? "forum-new-post" : undefined} aria-label={forumPost ? "New forum post" : undefined}
      className={typing ? "composer composer-with-typing" : "composer"} ref={form} onSubmit={submit} onPaste={paste}>
      {error && <p className="composer-error" role="alert">{error}</p>}
      {draftNotice && <p className="personal-agent-draft-status" role="status">{draftNotice}</p>}
      {conflict && !locked && <div className="composer-sync-conflict">
        <p role="status">{conflict.content ? "This draft changed on another device." : "This draft was cleared on another device."}</p>
        {conflict.content && <p className="composer-sync-preview">{conflict.content.text}</p>}
        <div className="composer-sync-actions">
          <button className="secondary" type="button" onClick={() => onResolveDraft(true)}>
            {conflict.content ? "Use synced draft" : "Discard this draft"}
          </button>
          <button className="secondary" type="button" onClick={() => onResolveDraft(false)}>Keep this draft</button>
        </div>
      </div>}
      {onPostTitleChange && <div className="forum-composer-title">
        <label htmlFor={titleId}>Title</label>
        <input ref={titleField} id={titleId} value={draft.title ?? ""} maxLength={forumPostTitleMaxLength} readOnly={locked}
          required onChange={(event) => onPostTitleChange(event.currentTarget.value)} />
      </div>}
      {postTags && <ForumTagOptions tags={postTags.available} selected={draft.tagIds ?? []} disabled={locked} onChange={postTags.onChange} />}
      <div className="composer-box">
        <DraftAttachments attachments={draft.attachments} disabled={locked} allowRetry={allowAttachments}
          onRemove={onRemove} onRetry={onRetry} />
        <div className="composer-row">
          <ReferenceTextarea label={label} describedBy={describedBy} placeholder={placeholder} text={draft.text} references={draft.references}
            leadingTools={allowAttachments && <AttachmentPicker disabled={locked} onSelect={onAdd} />}
            channelId={channelId} readOnly={locked} onChange={onChange} onSessionExpired={onSessionExpired} allowAgentMentions
            onTextInput={(text) => publisher.current?.input(text)} onBlur={() => publisher.current?.stop()}
            personalAgent={personalAgent} focusAtEnd={focusAtEnd} enableFormatting enableEmojiShortcodes onSubmit={() => form.current?.requestSubmit()} />
          <button type="submit" className="send" disabled={!ready}
            aria-label={draft.sending ? "Sending…" : draft.attempt ? "Retry send" : sendLabel}>
            {draft.sending ? "…" : draft.attempt ? "Retry" : forumPost ? "Publish" : <ChatIcon name="arrowUp" />}
          </button>
        </div>
      </div>
      {typing && <ConversationTyping {...typing} />}
    </form>
  );
}
