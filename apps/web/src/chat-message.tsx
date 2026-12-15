import { useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ChatAuthor, ChatMessage, EditMessageInput } from "@eldstad/protocol";
import { attachmentUrl } from "./api";
import { MessageAttachments } from "./attachments";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { GuestAuthorLabels } from "./guest-chat";
import { HandoffCard } from "./handoff-card";
import { DecisionButtons, DecisionContent } from "./decision-buttons";
import { MessageEditor } from "./message-editor";
import { MessageLinkPreview } from "./message-link-preview";
import { MessageText } from "./message-text";
import { SlackMessage } from "./slack-message";
import { useTimeFormatters } from "./time-format";

export type SaveMessageEdit = (messageId: string, edit: EditMessageInput) => Promise<ChatMessage>;
export type RemoveLinkPreview = (messageId: string, editVersion: number) => Promise<void>;
export type OpenMemberProfile = (person: ChatAuthor, opener: HTMLElement) => void;

export function messageAnchor(scope: "channel" | "thread", id: string) {
  return `${scope}-message-${id}`;
}

export function canChangeMessage(message: ChatMessage, userId: string) {
  const { id, kind, workspaceName } = message.author;
  return id === userId && (kind === undefined || kind === "person") && !workspaceName
    && !message.handoff && !message.slack && !message.deleted;
}

export function Message({ message, ownId, publicOrigin, attachmentChannelId, anchor, continuation, threadOpen,
  controls, onSaveEdit, onRemoveLinkPreview, onOpenChannel, onOpenProfile, onSessionExpired, children }: {
  message: ChatMessage; ownId: string; publicOrigin: string; attachmentChannelId?: string;
  continuation?: boolean; threadOpen?: boolean;
  anchor?: string; controls?: (onEdit?: () => void) => ReactNode; onSaveEdit?: SaveMessageEdit; children?: ReactNode;
  onRemoveLinkPreview?: RemoveLinkPreview;
  onOpenChannel?: (id: string) => void;
  onOpenProfile: OpenMemberProfile;
  onSessionExpired: () => void;
}) {
  const article = useRef<HTMLElement>(null);
  const { time, dateTime } = useTimeFormatters();
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<ChatMessage>();
  const content = saved && (saved.editVersion ?? 0) > (message.editVersion ?? 0) ? saved : message;
  const integration = message.author.kind === "integration";
  const agent = message.author.kind === "agent";
  const system = message.author.kind === "system";
  const owner = message.author.owner;
  const own = agent ? owner?.id === ownId : message.author.id === ownId;
  const canEdit = onSaveEdit && canChangeMessage(message, ownId);
  const editedLabel = content.editedAt && dateTime.format(new Date(content.editedAt));
  const sentAt = new Date(message.createdAt);
  const sentTime = time.format(sentAt);
  const sentTimestamp = dateTime.format(sentAt);
  const compact = continuation && !editing;
  const avatar = <Avatar name={message.author.name} avatarId={message.author.avatarId} own={own} kind={message.author.kind} />;

  function closeEditor() {
    setEditing(false);
    article.current?.querySelector<HTMLElement>(".message-menu > summary")?.focus({ preventScroll: true });
  }

  if (message.deleted) {
    return <article className="message deleted-message" id={anchor} tabIndex={anchor ? -1 : undefined} data-thread-open={threadOpen || undefined}>
      <div className="message-content"><p>Message deleted</p>{children}</div>
    </article>;
  }

  const body = editing && canEdit ? <MessageEditor body={content.body} references={content.references} channelId={attachmentChannelId}
    version={content.editVersion ?? 0} onSessionExpired={onSessionExpired}
    allowEmpty={Boolean(message.attachments?.length)} onCancel={closeEditor}
    onSave={async (edit) => {
      setSaved(await onSaveEdit(message.id, edit));
      closeEditor();
    }} />
    : message.handoff ? <HandoffCard handoff={message.handoff} ownId={ownId} publicOrigin={publicOrigin} />
    : integration && message.decision ? <DecisionContent heading={message.decision.heading} body={message.body} />
    : message.slack ? <SlackMessage content={message.slack} fallback={message.body} />
    : system ? <div className="message-text"><div className="message-copy">{content.body}</div></div>
    : content.body ? <MessageText body={content.body} references={content.references} onOpenChannel={onOpenChannel}
      markdown={agent} formatting={!integration} /> : null;
  const attachments = attachmentChannelId && message.attachments && <MessageAttachments attachments={message.attachments}
    getUrl={(id, preview) => attachmentUrl(attachmentChannelId, id, preview)} />;

  return (
    <article className="message" id={anchor} tabIndex={anchor ? -1 : undefined} ref={article}
      data-continuation={compact || undefined} data-thread-open={threadOpen || undefined}>
      {compact ? <time className="message-continuation-time" dateTime={message.createdAt} title={sentTimestamp} aria-hidden="true">{sentTime}</time>
        : integration || system ? avatar : <button type="button" className="profile-avatar-trigger" aria-haspopup="dialog"
          aria-label={`View profile for ${message.author.name}`} onClick={({ currentTarget }) => onOpenProfile(message.author, currentTarget)}>
          {avatar}
        </button>}
      <div className="message-content">
        <div className="message-header">
          <div className={compact ? "message-byline sr-only" : "message-byline"}>
            {compact || integration || system ? <strong>{message.author.name}</strong>
              : <button type="button" className="profile-name-trigger" aria-haspopup="dialog"
                onClick={({ currentTarget }) => onOpenProfile(message.author, currentTarget)}><strong>{message.author.name}</strong></button>}
            {integration && <span className="integration-label">Webhook</span>}
            {agent && <span className="integration-label agent-label">Agent</span>}
            <GuestAuthorLabels author={message.author} />
            {content.steeredAgent && <span className="integration-label agent-label">Steered agent</span>}
            <time dateTime={message.createdAt} title={sentTimestamp}>{sentTime}</time>
            {editedLabel && <time className="message-edited" dateTime={content.editedAt} title={`Edited ${editedLabel}`}>
              Edited<span className="sr-only"> {editedLabel}</span>
            </time>}
          </div>
          {controls?.(canEdit && !editing ? () => setEditing(true) : undefined)}
        </div>
        {message.pinnedAt && <p className="message-pin-label"><ChatIcon name="pin" /> Pinned</p>}
        {agent && owner && <p className="agent-owner">{owner.name}’s agent</p>}
        <div className="message-body">
          {body ?? attachments}
          {compact && editedLabel && <time className="message-edited continuation-edited" dateTime={content.editedAt}
            title={`Edited ${editedLabel}`} aria-hidden="true">Edited</time>}
        </div>
        {body && attachments}
        {integration && message.decision && <DecisionButtons key={message.id} messageId={message.id}
          decision={message.decision} dateTime={dateTime} onSessionExpired={onSessionExpired} />}
        {attachmentChannelId && !editing && !integration && !agent && !system && !message.slack && !message.handoff
          && !message.author.workspaceName && !message.author.guest && !message.linkPreviewRemoved && !content.linkPreviewRemoved && content.body &&
          <MessageLinkPreview channelId={attachmentChannelId} messageId={message.id} body={content.body}
            editVersion={content.editVersion ?? 0} onSessionExpired={onSessionExpired}
            onRemove={onRemoveLinkPreview && canChangeMessage(message, ownId)
              ? () => onRemoveLinkPreview(message.id, content.editVersion ?? 0) : undefined} />}
        {children}
      </div>
    </article>
  );
}
