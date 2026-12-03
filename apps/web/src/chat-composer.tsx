import { useId, useRef } from "react";
import type { ClipboardEvent, FormEvent } from "react";
import type { ChatMessage, MessageReference, SyncedComposerDraft } from "@eldstad/protocol";
import { AttachmentPicker, DraftAttachments } from "./attachments";
import { ChatIcon } from "./chat-icons";
import type { ChatRoute } from "./chat-navigation";
import { messageAnchor } from "./chat-message";
import { canSendDraft } from "./composer-attachments";
import type { Draft } from "./composer-attachments";
import { ConversationTyping, useTypingPublisher, type ComposerTyping } from "./conversation-typing";
import { ReferenceTextarea } from "./reference-textarea";
import { ReplyContext } from "./reply-context";

export function DraftMarker() {
  return <span className="conversation-draft-marker"><ChatIcon name="edit" /> Draft</span>;
}

export function Composer({ label, placeholder, draft, allowAttachments, channelId, onChange, onSend, onAdd, onRemove, onRetry,
  onSessionExpired, personalAgent, focusAtEnd, draftNotice, conflict, onResolveDraft, typing, reply = false, replyTo }: {
  label: string;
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
  reply?: boolean;
  replyTo?: ChatMessage;
}) {
  const form = useRef<HTMLFormElement>(null);
  const replyContextId = useId();
  const publisher = useTypingPublisher(typing);
  const sendLabel = reply ? "Send reply" : "Send message";
  const locked = Boolean(draft.attempt || draft.sending);
  const ready = canSendDraft(draft, allowAttachments);
  const error = draft.error ?? draft.selectionError ??
    (!allowAttachments && draft.attachments.length && !draft.attempt ? "Attachments aren’t available in shared channels." : undefined);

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
    <form className={typing ? "composer composer-with-typing" : "composer"} ref={form} onSubmit={submit} onPaste={paste}>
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
      <div className="composer-box">
        {replyTo && <ReplyContext id={replyContextId} message={replyTo} anchor={messageAnchor("thread", replyTo.id)} />}
        <DraftAttachments attachments={draft.attachments} disabled={locked} allowRetry={allowAttachments}
          onRemove={onRemove} onRetry={onRetry} />
        <div className="composer-row">
          {allowAttachments && <AttachmentPicker disabled={locked} onSelect={onAdd} />}
          <ReferenceTextarea label={label} descriptionId={replyTo ? replyContextId : undefined}
            placeholder={placeholder} text={draft.text} references={draft.references}
            channelId={channelId} readOnly={locked} onChange={onChange} onSessionExpired={onSessionExpired} allowAgentMentions
            onTextInput={(text) => publisher.current?.input(text)} onBlur={() => publisher.current?.stop()}
            personalAgent={personalAgent} focusAtEnd={focusAtEnd} enableFormatting onSubmit={() => form.current?.requestSubmit()} />
          <button type="submit" className="send" disabled={!ready}
            aria-label={draft.sending ? "Sending…" : draft.attempt ? "Retry send" : sendLabel}>
            {draft.sending ? "…" : draft.attempt ? "Retry" : <ChatIcon name="arrowUp" />}
          </button>
        </div>
      </div>
      {typing && <ConversationTyping {...typing} />}
    </form>
  );
}
