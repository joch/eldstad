import { Fragment, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ClipboardEvent, FormEvent, ReactNode } from "react";
import type {
  ChatAuthor, ChatChannel, ChatMessage, ChatPerson, ChatSnapshot, ChatUser, EditMessageInput, FederationChannel, FederationPending, MessageReactionEmoji,
  MessageReference, PersonalAgentOrigin, PersonalAgentWritingDraft, SavedMessage, SendMessageInput, SyncedComposerDraft,
} from "@eldstad/protocol";
import { personalAgentQuestionLimit } from "@eldstad/protocol";
import { api, ApiError, attachmentUrl, messageForError } from "./api";
import type { BrowserSession, CompanySsoResult, ConversationLinkKind } from "./api";
import { AccountSettings } from "./account-settings";
import type { SettingsEntry } from "./account-settings";
import { ActionMenu, CopyLinkAction } from "./action-menu";
import { ActivityInbox } from "./activity-inbox";
import type { ActivityDestination, ActivityReturn } from "./activity-inbox";
import { AttachmentPicker, DraftAttachments, MessageAttachments } from "./attachments";
import { Avatar } from "./avatar";
import { ChannelDetails } from "./channel-details";
import { channelGroupKey, groupedChannelKeys } from "./channel-groups";
import { JoinSharedChannel } from "./channel-sharing";
import { useActivity, useChannelDirectory, useChatData, useSavedMessages } from "./chat-data";
import { ChatIcon, GroupAvatar } from "./chat-icons";
import { canSendDraft, EMPTY_DRAFT, useComposerDrafts } from "./composer-attachments";
import type { Draft } from "./composer-attachments";
import { draftScope, parseDraftScope } from "./composer-draft-storage";
import { continuesMessageGroup, threadReplyPreview } from "./conversation-timeline";
import "./conversation-timeline.css";
import { useDraftDestinations } from "./draft-destinations";
import { GuestAuthorLabels } from "./guest-chat";
import { HandoffCard } from "./handoff-card";
import { MemberProfileCard } from "./member-profile-card";
import { clearMentionPushOnSignOut } from "./mention-notifications";
import { DeleteMessageDialog, MessageControls, MessageReactionsDialog, ReactionList } from "./message-actions";
import { MessageEditor } from "./message-editor";
import { MessageText } from "./message-text";
import { MessageLinkPreview } from "./message-link-preview";
import { PersonalAgentComposer, PersonalAgentPage, PersonalAgentPreview } from "./personal-agent";
import { defaultPersonalAgentName, sameAgentOrigin, usePersonalAgent } from "./personal-agent-data";
import { useRecentConversations } from "./recent-conversations";
import { ReferenceTextarea } from "./reference-textarea";
import { ResizableColumn } from "./resizable-column";
import { SavedMessages } from "./saved-messages";
import { Search } from "./search";
import type { SearchDraft, SearchView } from "./search";
import type { SearchDestination } from "./search-destinations";
import { useSharedChatData, useSharedDirectory } from "./shared-chat-data";
import { ChannelGroupRows, DismissibleDirectMessage, useCollapsedChannelGroups } from "./sidebar-organization";
import { phoneLayoutQuery, useSidebarSwipe } from "./sidebar-swipe";
import { SlackMessage } from "./slack-message";
import { ThreadAgentRuns } from "./thread-agent-runs";
import { useTimeFormatters } from "./time-format";

type SaveMessageEdit = (messageId: string, edit: EditMessageInput) => Promise<ChatMessage>;
type ChatLink = { kind: "activity" }
  | { kind: "saved" }
  | { kind: "personal-agent"; runId?: string }
  | { kind: "channels" | ConversationLinkKind; id: string }
  | { kind: "shared"; id: string; threadId?: string; messageId?: string };
type ChatRoute = {
  link: ChatLink | null;
  knownChannelId?: string;
  fromActivity?: boolean;
  fromSaved?: boolean;
  activityReturn?: ActivityReturn;
  resumeDraft?: string;
  fromSearch?: string;
  agentContext?: PersonalAgentOrigin;
};
type ChatHistoryState = {
  eldstadFromActivity?: true;
  eldstadFromSaved?: true;
  eldstadActivityReturn?: ActivityReturn;
  eldstadFromSearch?: string;
  eldstadSearchReturn?: string;
  eldstadAgentContext?: PersonalAgentOrigin;
};
type LinkResolution = { route: ChatRoute; channelId?: string; error?: "unavailable" | "offline" };
type ConversationTarget = { kind: "channels" | "shared"; id: string };
type DeleteTarget = { messageId: string; threadId: string | null; channelId: string; opener?: HTMLElement };
type OpenMemberProfile = (person: ChatAuthor, opener: HTMLElement) => void;

function currentLink(): ChatLink | null {
  if (/^\/activity\/?$/.test(window.location.pathname)) return { kind: "activity" };
  if (/^\/saved\/?$/.test(window.location.pathname)) return { kind: "saved" };
  if (/^\/personal-agent\/?$/.test(window.location.pathname)) {
    const runId = new URLSearchParams(window.location.search).get("run")?.toLowerCase();
    return { kind: "personal-agent", runId: runId && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(runId) ? runId : undefined };
  }
  const shared = /^\/shared\/([^/]+)(?:\/threads\/([^/]+))?\/?$/.exec(window.location.pathname);
  if (shared?.[1]) return {
    kind: "shared", id: shared[1].toLowerCase(), threadId: shared[2]?.toLowerCase(),
    messageId: new URLSearchParams(window.location.search).get("message")?.toLowerCase(),
  };
  const match = /^\/(channels|threads|messages|handoffs)\/([^/]+)\/?$/.exec(window.location.pathname);
  if (!match) return null;
  const [, kind, id] = match;
  if (!(kind === "channels" || kind === "threads" || kind === "messages" || kind === "handoffs") || !id) return null;
  return { kind, id: id.toLowerCase() };
}

function currentRoute(): ChatRoute {
  const link = currentLink();
  const state = window.history.state as ChatHistoryState | null;
  const activityReturn = link?.kind === "activity" && state?.eldstadActivityReturn;
  return {
    link,
    fromActivity: link?.kind !== "activity" && state?.eldstadFromActivity === true,
    fromSaved: link?.kind === "messages" && state?.eldstadFromSaved === true,
    activityReturn: activityReturn || undefined,
    fromSearch: link?.kind === "messages" ? state?.eldstadFromSearch : undefined,
    agentContext: link?.kind === "personal-agent" ? state?.eldstadAgentContext : undefined,
  };
}

function chatPath(link: ChatLink | null) {
  if (!link) return "/";
  if (link.kind === "activity" || link.kind === "saved") return `/${link.kind}`;
  if (link.kind === "personal-agent") return link.runId ? `/personal-agent?run=${encodeURIComponent(link.runId)}` : "/personal-agent";
  const base = "/" + link.kind + "/" + encodeURIComponent(link.id);
  if (link.kind !== "shared") return base;
  const thread = link.threadId ? "/threads/" + encodeURIComponent(link.threadId) : "";
  const message = link.messageId ? "?message=" + encodeURIComponent(link.messageId) : "";
  return base + thread + message;
}

function messageAnchor(scope: "channel" | "thread", id: string) {
  return `${scope}-message-${id}`;
}

function DraftMarker() {
  return <span className="conversation-draft-marker"><ChatIcon name="edit" /> Draft</span>;
}

export function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true" />Eldstad</div>;
}

function GroupParticipants({ participants, ownId, onAddPeople }: {
  participants: ChatPerson[];
  ownId: string;
  onAddPeople: (recipients: string[], opener: HTMLButtonElement | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  return <>
    <button type="button" className="text-button direct-participants-button" aria-haspopup="dialog" ref={opener}
      onClick={() => dialog.current?.showModal()}>{participants.length} people</button>
    <dialog className="members-dialog direct-participants-dialog" ref={dialog} aria-labelledby={titleId}
      onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <h2 id={titleId}>Conversation participants</h2>
          <button type="button" className="icon-button" autoFocus aria-label="Close participants"
            onClick={() => dialog.current?.close()}><ChatIcon name="close" /></button>
        </header>
        <ul aria-label="Participants">
          {participants.map(({ id, name, avatarId }) => <li key={id}>
            <Avatar name={name} avatarId={avatarId} own={id === ownId} /><span>{name}{id === ownId && " (you)"}</span>
          </li>)}
        </ul>
        <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => {
          dialog.current?.close();
          onAddPeople(participants.filter(({ id }) => id !== ownId).map(({ id }) => id), opener.current);
        }}>Add people…</button>
      </div>
    </dialog>
  </>;
}

function canChangeMessage(message: ChatMessage, userId: string) {
  const { id, kind, workspaceName } = message.author;
  return id === userId && (kind === undefined || kind === "person") && !workspaceName
    && !message.handoff && !message.slack && !message.deleted;
}

function Message({ message, ownId, publicOrigin, attachmentChannelId, anchor, continuation, threadOpen,
  controls, onSaveEdit, onOpenChannel, onOpenProfile, onSessionExpired, children }: {
  message: ChatMessage; ownId: string; publicOrigin: string; attachmentChannelId?: string;
  continuation?: boolean; threadOpen?: boolean;
  anchor?: string; controls?: (onEdit?: () => void) => ReactNode; onSaveEdit?: SaveMessageEdit; children?: ReactNode;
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
  const owner = message.author.owner;
  const own = agent ? owner?.id === ownId : message.author.id === ownId;
  const canEdit = onSaveEdit && canChangeMessage(message, ownId);
  const editedLabel = content.editedAt && dateTime.format(new Date(content.editedAt));
  const sentTime = time.format(new Date(message.createdAt));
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

  return (
    <article className="message" id={anchor} tabIndex={anchor ? -1 : undefined} ref={article}
      data-continuation={compact || undefined} data-thread-open={threadOpen || undefined}>
      {compact ? <time className="message-continuation-time" dateTime={message.createdAt} aria-hidden="true">{sentTime}</time>
        : integration ? avatar : <button type="button" className="profile-avatar-trigger" aria-haspopup="dialog"
          aria-label={`View profile for ${message.author.name}`} onClick={({ currentTarget }) => onOpenProfile(message.author, currentTarget)}>
          {avatar}
        </button>}
      <div className="message-content">
        <div className="message-header">
          <div className={compact ? "message-byline sr-only" : "message-byline"}>
            {compact || integration ? <strong>{message.author.name}</strong>
              : <button type="button" className="profile-name-trigger" aria-haspopup="dialog"
                onClick={({ currentTarget }) => onOpenProfile(message.author, currentTarget)}><strong>{message.author.name}</strong></button>}
            {integration && <span className="integration-label">Webhook</span>}
            {agent && <span className="integration-label agent-label">Agent</span>}
            <GuestAuthorLabels author={message.author} />
            {content.steeredAgent && <span className="integration-label agent-label">Steered agent</span>}
            <time dateTime={message.createdAt}>{sentTime}</time>
            {editedLabel && <time className="message-edited" dateTime={content.editedAt} title={`Edited ${editedLabel}`}>
              Edited<span className="sr-only"> {editedLabel}</span>
            </time>}
          </div>
          {controls?.(canEdit && !editing ? () => setEditing(true) : undefined)}
        </div>
        {message.pinnedAt && <p className="message-pin-label"><ChatIcon name="pin" /> Pinned</p>}
        {agent && owner && <p className="agent-owner">{owner.name}’s agent</p>}
        {editing && canEdit ? <MessageEditor body={content.body} references={content.references} channelId={attachmentChannelId}
          version={content.editVersion ?? 0} onSessionExpired={onSessionExpired}
          allowEmpty={Boolean(message.attachments?.length)} onCancel={closeEditor}
          onSave={async (edit) => {
            setSaved(await onSaveEdit(message.id, edit));
            closeEditor();
          }} />
          : message.handoff ? <HandoffCard handoff={message.handoff} ownId={ownId} publicOrigin={publicOrigin} />
          : message.slack ? <SlackMessage content={message.slack} fallback={message.body} />
          : content.body ? <MessageText body={content.body} references={content.references} onOpenChannel={onOpenChannel}
            markdown={agent} formatting={!integration} /> : null}
        {compact && editedLabel && <time className="message-edited continuation-edited" dateTime={content.editedAt}
          title={`Edited ${editedLabel}`} aria-hidden="true">Edited</time>}
        {attachmentChannelId && message.attachments && <MessageAttachments attachments={message.attachments}
          getUrl={(id, preview) => attachmentUrl(attachmentChannelId, id, preview)} />}
        {attachmentChannelId && !editing && !integration && !agent && !message.slack && !message.handoff
          && !message.author.workspaceName && !message.author.guest && content.body &&
          <MessageLinkPreview channelId={attachmentChannelId} messageId={message.id} body={content.body}
            editVersion={content.editVersion ?? 0} onSessionExpired={onSessionExpired} />}
        {children}
      </div>
    </article>
  );
}

function QueuedMessage({ entry, offline, orphanedReply, onRetry }: {
  entry: FederationPending;
  offline: boolean;
  orphanedReply: boolean;
  onRetry?: (id: string, signal: AbortSignal) => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const request = useRef<AbortController>(null);
  const statusId = useId();
  const rejected = entry.status === "rejected";
  const delayed = !rejected && (entry.delayed || offline);

  useEffect(() => () => request.current?.abort(), []);

  async function retry() {
    if (!onRetry || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRetrying(true);
    setRetryError("");
    try {
      await onRetry(entry.idempotencyKey, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
    } catch (error) {
      if (!controller.signal.aborted) setRetryError(messageForError(error, "Could not retry delivery. Try again."));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setRetrying(false);
    }
  }

  return <article className="message queued-message">
    <div className="message-content">
      {orphanedReply && <p className="input-hint">Thread reply</p>}
      <MessageText body={entry.body} />
      <div className="queued-message-status">
        <p className={rejected || delayed ? "form-error" : "input-hint"} id={statusId} role="status">
          {rejected ? `Not delivered. ${entry.error ?? "The other workspace rejected this message."}`
            : retrying ? "Retrying delivery…" : delayed ? "Delivery delayed" : "Sending…"}
        </p>
        {delayed && onRetry && <button type="button" className="text-button" disabled={retrying}
          aria-describedby={statusId} onClick={() => void retry()}>Retry delivery</button>}
      </div>
      {!rejected && retryError && <p className="form-error" role="alert">{retryError}</p>}
    </div>
  </article>;
}

function Timeline({
  scope, messages, ownId, publicOrigin, attachmentChannelId, firstUnread, onRead, markingRead, emptyLabel, renderActions, renderControls,
  onSaveEdit, onOpenChannel, onOpenProfile, onSessionExpired, pending = [], sharedOffline = false, onRetryDelivery, autoRead, readPosition, readVisit, offline,
  threadParent, activeThreadId,
}: {
  scope: "channel" | "thread";
  messages: ChatMessage[];
  ownId: string;
  publicOrigin: string;
  attachmentChannelId?: string;
  firstUnread?: string;
  onRead: (through: number, automatic?: boolean) => void;
  markingRead: boolean;
  autoRead: boolean;
  readPosition: number;
  readVisit: ChatRoute;
  offline: boolean;
  emptyLabel: string;
  threadParent?: ReactNode;
  activeThreadId?: string;
  renderActions?: (message: ChatMessage) => ReactNode;
  renderControls?: (message: ChatMessage, onEdit?: () => void) => ReactNode;
  onSaveEdit?: SaveMessageEdit;
  onOpenChannel?: (id: string) => void;
  onOpenProfile: OpenMemberProfile;
  onSessionExpired: () => void;
  pending?: FederationPending[];
  sharedOffline?: boolean;
  onRetryDelivery?: (id: string, signal: AbortSignal) => Promise<void>;
}) {
  const list = useRef<HTMLDivElement>(null);
  const { date: formatDate } = useTimeFormatters();
  const jumpButton = useRef<HTMLButtonElement>(null);
  const [showJump, setShowJump] = useState(false);
  const lastMessage = pending.at(-1)?.idempotencyKey ?? messages.at(-1)?.id;
  const positioned = useRef(false);
  const initialUnread = useRef(firstUnread);
  const stickToEnd = useRef(true);
  const lastSequence = messages.at(-1)?.sequence;
  const readProgress = useRef({ visit: readVisit, position: readPosition, heldUnread: false, attempted: undefined as number | undefined });

  const updateJump = useCallback((element: HTMLDivElement) => {
    const visible = element.clientHeight > 0 && element.scrollHeight - element.clientHeight - element.scrollTop > 120;
    if (!visible && element.clientHeight > 0 && document.activeElement === jumpButton.current) {
      element.focus({ preventScroll: true });
    }
    setShowJump(visible);
  }, []);

  useLayoutEffect(() => {
    const progress = readProgress.current;
    if (progress.visit !== readVisit) {
      readProgress.current = { visit: readVisit, position: readPosition, heldUnread: false, attempted: undefined };
      return;
    }
    // A read position can move backwards when marked unread from another session.
    if (readPosition < progress.position) progress.heldUnread = true;
    if (offline) progress.attempted = undefined;
    progress.position = readPosition;
  }, [readPosition, readVisit, offline]);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    if (!positioned.current && initialUnread.current) {
      const marker = element.querySelector(".unread-line");
      if (marker) {
        element.scrollTop += marker.getBoundingClientRect().top - element.getBoundingClientRect().top - 16;
      }
    } else if (stickToEnd.current && (positioned.current || scope === "channel")) {
      element.scrollTop = element.scrollHeight;
    }
    positioned.current = true;
    stickToEnd.current = element.scrollHeight - element.clientHeight - element.scrollTop < 64;
  }, [lastMessage, scope]);

  useLayoutEffect(() => {
    if (list.current) updateJump(list.current);
  }, [messages, pending, updateJump]);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const observer = new ResizeObserver(() => updateJump(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, [updateJump]);

  const checkReadPosition = useEffectEvent((element: HTMLDivElement) => {
    const progress = readProgress.current;
    if (!element.clientHeight || document.visibilityState !== "visible" || !document.hasFocus() || document.querySelector("dialog:modal")) return;
    if (element.scrollHeight - element.clientHeight - element.scrollTop > 2) {
      if (!markingRead) progress.attempted = undefined;
      return;
    }
    if (!autoRead || !firstUnread || markingRead || offline || progress.heldUnread
      || lastSequence === undefined || lastSequence === progress.attempted) return;
    progress.attempted = lastSequence;
    onRead(lastSequence, true);
  });

  useEffect(() => {
    const element = list.current;
    if (!element || !autoRead || !firstUnread || offline) return;
    let frame = 0;
    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (element) checkReadPosition(element);
      });
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    element.addEventListener("scroll", schedule, { passive: true });
    document.addEventListener("visibilitychange", schedule);
    document.addEventListener("close", schedule, true);
    window.addEventListener("focus", schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      element.removeEventListener("scroll", schedule);
      document.removeEventListener("visibilitychange", schedule);
      document.removeEventListener("close", schedule, true);
      window.removeEventListener("focus", schedule);
    };
  }, [autoRead, firstUnread, lastSequence, markingRead, offline, readPosition, readVisit]);

  function jumpToLatest() {
    const element = list.current;
    if (!element) return;
    stickToEnd.current = true;
    element.scrollTop = element.scrollHeight;
    if (document.activeElement === jumpButton.current) {
      const latest = !pending.length && lastMessage ? document.getElementById(messageAnchor(scope, lastMessage)) : undefined;
      (latest ?? element).focus({ preventScroll: true });
    }
    updateJump(element);
  }

  return (
    <div className="conversation-timeline">
      {showJump && <button type="button" className="timeline-jump" ref={jumpButton} onClick={jumpToLatest}>
        <ChatIcon name="chevronDown" /> Jump to latest
      </button>}
      <div className="timeline" ref={list} role="log" tabIndex={-1} aria-label={scope === "channel" ? "Channel messages" : "Thread replies"}
        onLoad={({ currentTarget, target }) => {
          if (!(target instanceof HTMLImageElement)) return;
          if (stickToEnd.current) currentTarget.scrollTop = currentTarget.scrollHeight;
          updateJump(currentTarget);
        }}
        onScroll={({ currentTarget }) => {
          stickToEnd.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop < 64;
          updateJump(currentTarget);
        }}>
        {threadParent && <>
          <div className="thread-parent">{threadParent}</div>
          {messages.length > 0 && <div className="thread-reply-divider">{messages.length} {messages.length === 1 ? "reply" : "replies"}</div>}
        </>}
        {messages.length === 0 && pending.length === 0 && <p className="empty">{emptyLabel}</p>}
        {messages.map((message, index) => {
          const date = new Date(message.createdAt);
          const previous = messages[index - 1];
          const newDay = scope === "channel" && date.toDateString() !== (previous && new Date(previous.createdAt).toDateString());
          const dayLabel = newDay ? date.toDateString() === new Date().toDateString() ? "Today" : formatDate.format(date) : undefined;
          const unread = message.id === firstUnread;
          const threadOpen = message.id === activeThreadId;
          const continuation = !unread && !threadOpen && previous?.id !== activeThreadId && continuesMessageGroup(previous, message);
          return (
            <Fragment key={message.id}>
              {dayLabel && !unread && <div className="day-divider">{dayLabel}</div>}
              {unread && (
                <div className="unread-line">
                  <span>Unread</span>{dayLabel && <span className="unread-date">{dayLabel}</span>}
                  <button type="button" className="text-button" aria-label={`Mark ${scope} as read`} disabled={markingRead}
                    onClick={() => { if (lastSequence !== undefined) onRead(lastSequence); }}>Mark read</button>
                </div>
              )}
              <Message message={message} ownId={ownId} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId} anchor={messageAnchor(scope, message.id)}
                controls={(onEdit) => renderControls?.(message, onEdit)} onSaveEdit={onSaveEdit} onOpenChannel={onOpenChannel}
                onOpenProfile={onOpenProfile} onSessionExpired={onSessionExpired} continuation={continuation} threadOpen={threadOpen}>
                {renderActions?.(message)}
              </Message>
            </Fragment>
          );
        })}
        {pending.map((entry) => (
          <QueuedMessage key={entry.idempotencyKey} entry={entry} offline={sharedOffline}
            orphanedReply={scope === "channel" && entry.threadId !== null} onRetry={onRetryDelivery} />
        ))}
      </div>
    </div>
  );
}

function Composer({ label, placeholder, draft, allowAttachments, channelId, onChange, onSend, onAdd, onRemove, onRetry,
  onSessionExpired, personalAgent, focusAtEnd, draftNotice, conflict, onResolveDraft, reply = false }: {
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
  reply?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const sendLabel = reply ? "Send reply" : "Send message";
  const locked = Boolean(draft.attempt || draft.sending);
  const ready = canSendDraft(draft, allowAttachments);
  const error = draft.error ?? draft.selectionError ??
    (!allowAttachments && draft.attachments.length && !draft.attempt ? "Attachments aren’t available in shared channels." : undefined);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (ready) onSend();
  }

  function paste(event: ClipboardEvent<HTMLFormElement>) {
    if (locked || !allowAttachments || !(event.target instanceof HTMLTextAreaElement)) return;
    const images = Array.from(event.clipboardData.files).filter(({ type }) => type.startsWith("image/"));
    if (!images.length) return;
    event.preventDefault();
    onAdd(images);
  }

  return (
    <form className="composer" ref={form} onSubmit={submit} onPaste={paste}>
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
        <DraftAttachments attachments={draft.attachments} disabled={locked} allowRetry={allowAttachments}
          onRemove={onRemove} onRetry={onRetry} />
        <div className="composer-row">
          {allowAttachments && <AttachmentPicker disabled={locked} onSelect={onAdd} />}
          <ReferenceTextarea label={label} placeholder={placeholder} text={draft.text} references={draft.references}
            channelId={channelId} readOnly={locked} onChange={onChange} onSessionExpired={onSessionExpired} allowAgentMentions
            personalAgent={personalAgent} focusAtEnd={focusAtEnd} enableFormatting onSubmit={() => form.current?.requestSubmit()} />
          <button type="submit" className="send" disabled={!ready}
            aria-label={draft.sending ? "Sending…" : draft.attempt ? "Retry send" : sendLabel}>
            {draft.sending ? "…" : draft.attempt ? "Retry" : <span aria-hidden="true">↑</span>}
          </button>
        </div>
      </div>
    </form>
  );
}

export function Chat({ user, googleSignIn, passkeySignIn, openSettingsSection, googleLinkError, demo, companySsoResult,
  onSignInOptionsChanged, onProfileUpdated, onSignOut }: {
  user: ChatUser; onProfileUpdated: (user: ChatUser) => void; onSignOut: () => void;
  googleSignIn: boolean; passkeySignIn: boolean; openSettingsSection?: "security" | "signin"; googleLinkError?: string;
  demo: boolean; companySsoResult?: CompanySsoResult;
  onSignInOptionsChanged: (session: BrowserSession) => void;
}) {
  const { time, dateTime } = useTimeFormatters();
  const { directory, failed: directoryFailed, refresh: refreshDirectory } = useChannelDirectory(onSignOut);
  const { directory: sharedDirectory, refresh: refreshSharedDirectory } = useSharedDirectory(onSignOut);
  const [route, setRoute] = useState(currentRoute);
  const [linkResolution, setLinkResolution] = useState<LinkResolution>();
  const [linkAttempt, setLinkAttempt] = useState(0);
  const { link, knownChannelId } = route;
  const resolution = linkResolution?.route === route ? linkResolution : undefined;
  const activityOpen = link?.kind === "activity";
  const savedOpen = link?.kind === "saved";
  const personalAgentLink = link?.kind === "personal-agent" ? link : null;
  const personalAgent = usePersonalAgent(Boolean(personalAgentLink), onSignOut, personalAgentLink?.runId);
  const personalAgentName = personalAgent.data?.agent?.name ?? defaultPersonalAgentName;
  const [personalPrompt, setPersonalPrompt] = useState<PersonalAgentOrigin>();
  const [agentSetupOrigin, setAgentSetupOrigin] = useState<PersonalAgentOrigin>();
  const [usedAgentRuns, setUsedAgentRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [personalDraftFeedback, setPersonalDraftFeedback] = useState<{ scope: string; message?: string; error?: string }>();
  const sharedLink = link?.kind === "shared" ? link : null;
  const selectedLocalId = sharedLink || activityOpen || savedOpen || personalAgentLink ? undefined : link?.kind === "channels" ? link.id
    : link ? knownChannelId ?? resolution?.channelId : directory?.defaultChannelId;
  const selectedChannelId = sharedLink?.id ?? selectedLocalId;
  const local = useChatData(activityOpen ? directory?.defaultChannelId : selectedLocalId, onSignOut, refreshDirectory);
  const shared = useSharedChatData(sharedLink?.id, onSignOut, refreshSharedDirectory);
  const { data: activityData, failed: activityFailed, refresh: refreshActivity } = useActivity(onSignOut);
  const { data: savedData, failed: savedFailed, refresh: refreshSaved } = useSavedMessages(onSignOut);
  const savedMessageIds = new Set(savedData?.messages.map(({ messageId }) => messageId));
  const directMessages = directory?.directMessages ?? [];
  const archivedChannels = directory?.archivedChannels ?? [];
  const visibleChannelIds = new Set([...(directory?.channels ?? []), ...archivedChannels, ...directMessages].map(({ id }) => id));
  const unreadDirectCount = directMessages.filter(({ direct }) => !direct?.sidebarClosed && direct?.unread).length;
  const activityThreads = activityData?.threads.filter(({ channelId }) => visibleChannelIds.has(channelId));
  const activityMentions = activityData?.mentions?.filter(({ channelId }) => visibleChannelIds.has(channelId));
  const activityHandoffs = activityData?.handoffs?.filter(({ channelId }) => visibleChannelIds.has(channelId));
  const scheduledActivity = activityData?.scheduledTasks;
  const unreadScheduledActivity = scheduledActivity?.filter(({ unread }) => unread).length ?? 0;
  const focusedRun = personalAgentLink?.runId ? personalAgent.data?.runs.find(({ id }) => id === personalAgentLink.runId) : undefined;
  const scheduledToAcknowledge = scheduledActivity?.find(({ runId, unread }) => unread && runId === focusedRun?.id)?.runId;
  const unreadMentions = activityMentions?.filter(({ unread }) => unread) ?? [];
  const unreadHandoffs = activityHandoffs?.filter(({ unread }) => unread) ?? [];
  const unreadActivityCount = unreadMentions.length + unreadHandoffs.length + unreadScheduledActivity
    + (activityThreads?.filter(({ unreadCount }) => unreadCount > 0).length ?? 0);
  const activityBadgeLabel = `${unreadActivityCount} unread ${unreadActivityCount === 1 ? "item" : "items"}`;
  const workspace = directory?.workspace;
  const groups = directory?.channelGroups ?? [];
  const { collapsedGroups, toggleGroup } = useCollapsedChannelGroups(user.id, workspace?.id);
  const [ownershipChange, setOwnershipChange] = useState<{
    route: ChatRoute; previous: ChatChannel; channel: ChatChannel; newOwnerName?: string;
  }>();
  const currentOwnershipChange = ownershipChange?.route === route ? ownershipChange : undefined;
  const localChannel = local.snapshot?.channel;
  const updatedChannel = currentOwnershipChange?.previous === localChannel ? currentOwnershipChange?.channel : undefined;
  const channel = sharedLink ? shared.snapshot && {
    ...shared.snapshot.channel, visibility: "private" as const, canManageSettings: false,
    canManageWebhooks: false, canManageMembers: false, canShare: false,
  } : updatedChannel ?? localChannel;
  const direct = sharedLink ? undefined : local.snapshot?.channel.direct;
  const groupParticipants = direct && "participants" in direct ? direct.participants : undefined;
  const directAvatarId = direct && "peerId" in direct ? direct.avatarId : undefined;
  const messages = sharedLink ? shared.snapshot?.messages : local.snapshot?.messages;
  const status = sharedLink ? shared.status : local.status;
  const channels = (directory?.channels ?? []).filter(({ id }) => local.status !== "unavailable" || id !== selectedLocalId);
  const sharedChannels = (sharedDirectory?.channels ?? []).filter(({ id }) => status !== "unavailable" || id !== sharedLink?.id);
  const refresh = sharedLink ? shared.refresh : local.refresh;
  const loadedChannelId = local.snapshot?.channel.id;
  const listedChannel = loadedChannelId && visibleChannelIds.has(loadedChannelId);
  const emptyDirectMessage = Boolean(local.snapshot?.channel.direct && !local.snapshot.messages.length);
  let recentKey: string | undefined;
  if (!activityOpen && channel && status !== "unavailable") {
    if (sharedLink) recentKey = "shared:" + sharedLink.id;
    else if (listedChannel) {
      if (groupParticipants) recentKey = "group:" + channel.id;
      else recentKey = direct && "peerId" in direct ? "person:" + direct.peerId : "channel:" + channel.id;
    }
  }
  const recentKeys = useRecentConversations(user.id, recentKey);
  const [mobileNav, setMobileNav] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchRecipients, setSearchRecipients] = useState<readonly string[]>();
  const [searchChannelId, setSearchChannelId] = useState<string>();
  const [searchRestore, setSearchRestore] = useState<SearchView>();
  const [accountPanel, setAccountPanel] = useState<SettingsEntry | undefined>(() => openSettingsSection
    ? { section: openSettingsSection } : undefined);
  const [securityError, setSecurityError] = useState(googleLinkError);
  const [ssoResult, setSsoResult] = useState(companySsoResult);
  const [closingDirect, setClosingDirect] = useState<string>();
  const [sidebarError, setSidebarError] = useState("");
  const [joinOpen, setJoinOpen] = useState(false);
  const [detailsRoute, setDetailsRoute] = useState<ChatRoute>();
  const detailsOpen = detailsRoute === route;
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>();
  const [reactionTarget, setReactionTarget] = useState<{
    channelId: string; messageId: string; opener: HTMLElement; visit: ChatRoute;
  }>();
  const activeReactionTarget = reactionTarget?.visit === route ? reactionTarget : undefined;
  const [profileTarget, setProfileTarget] = useState<{ person: ChatAuthor; opener: HTMLElement; visit: ChatRoute }>();
  const activeProfile = profileTarget?.visit === route ? profileTarget : undefined;
  const sidebarSwipeRef = useSidebarSwipe(!mobileNav && !searchOpen && !accountPanel && !joinOpen && !deleteTarget && !detailsOpen
    && !activeReactionTarget && !activeProfile, setMobileNav);
  const { drafts, getDraft, updateDraft, clearDraft, addAttachments, removeAttachment, retryAttachment,
    resolveDraft, syncState, acceptAgentThreadDraft } = useComposerDrafts(onSignOut, user.id);
  const draftDestinations = useDraftDestinations(drafts, directory, sharedChannels, searchOpen && searchRecipients === undefined, onSignOut);
  const draftConversations = new Set([...draftDestinations.values()].map(({ kind, channelId }) => draftScope(kind, channelId)));
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [actionsInFlight, setActionsInFlight] = useState<string[]>([]);
  const [explicitUnread, setExplicitUnread] = useState<{ visit: ChatRoute; scope: string }>();
  const outgoing = useRef(new Set<string>());
  const actionRequests = useRef(new Set<string>());
  const backButton = useRef<HTMLButtonElement>(null);
  const threadHeading = useRef<HTMLHeadingElement>(null);
  const channelListButton = useRef<HTMLButtonElement>(null);
  const activeChannel = useRef<HTMLButtonElement>(null);
  const searchOpener = useRef<HTMLElement>(null);
  const railSearch = useRef<HTMLButtonElement>(null);
  const searchVisits = useRef(new Map<string, SearchView>());
  const searchDestination = useRef<string>(undefined);
  const directMessageButton = useRef<HTMLButtonElement>(null);
  const conversationHeading = useRef<HTMLHeadingElement>(null);
  const focusConversation = useRef<ConversationTarget>(undefined);
  const activityHeading = useRef<HTMLHeadingElement>(null);
  const savedHeading = useRef<HTMLHeadingElement>(null);
  const agentHeading = useRef<HTMLHeadingElement>(null);
  const accountButton = useRef<HTMLElement>(null);
  const signOutRequest = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const settingsOpener = useRef<HTMLElement>(null);
  const channelMenuButton = useRef<HTMLElement>(null);
  const channelDetailsButton = useRef<HTMLButtonElement>(null);
  const joinButton = useRef<HTMLButtonElement>(null);
  const focusAfterDelete = useRef<{ target: DeleteTarget; route: ChatRoute }>(undefined);
  const profileVersion = useRef<string>(undefined);
  const profileEdits = useRef(0);
  const messageLink = link && link.kind !== "channels" && link.kind !== "shared" && link.kind !== "activity" && link.kind !== "saved"
    && link.kind !== "personal-agent" ? link : null;
  const linkedMessage = messageLink && messages?.find((message) => messageLink.kind === "handoffs"
    ? message.handoff?.id === messageLink.id : message.id === messageLink.id);
  const missingSharedThread = Boolean(sharedLink?.threadId && !messages?.some(({ id, threadId }) => id === sharedLink.threadId && threadId === null));
  const linkedSharedMessage = sharedLink?.messageId && messages?.find((message) => message.id === sharedLink.messageId
    && message.threadId === (sharedLink.threadId ?? null));
  const unavailableLink = missingSharedThread || Boolean(sharedLink?.messageId && !linkedSharedMessage)
    || (messageLink && (!linkedMessage || (messageLink.kind === "threads" && linkedMessage.threadId !== null)));
  const threadId = unavailableLink ? null : sharedLink ? sharedLink.threadId ?? null
    : messageLink?.kind === "threads" ? linkedMessage?.id ?? null : linkedMessage?.threadId ?? null;
  const focusId = linkedSharedMessage ? messageAnchor(threadId ? "thread" : "channel", linkedSharedMessage.id)
    : linkedMessage && (messageLink?.kind === "handoffs" ? `handoff-${messageLink.id}`
      : messageLink?.kind === "messages" ? messageAnchor(threadId ? "thread" : "channel", linkedMessage.id) : null);
  const mentionToAcknowledge = messageLink?.kind === "messages" && linkedMessage && !linkedMessage.deleted
    && unreadMentions.some(({ messageId }) => messageId === linkedMessage.id) ? linkedMessage.id : undefined;
  const handoffToAcknowledge = messageLink?.kind === "handoffs" && linkedMessage && !linkedMessage.deleted
    && unreadHandoffs.some(({ handoffId }) => handoffId === messageLink.id) ? messageLink.id : undefined;
  const agentRunAnchor = focusedRun && `personal-agent-run-${focusedRun.id}`;
  const activityAnchor = route.fromActivity && (focusId || agentRunAnchor);
  const fromSearch = route.fromSearch !== undefined && searchVisits.current.has(route.fromSearch);
  const centeredAnchor = (fromSearch || route.fromSaved) && focusId;
  const acknowledgedId = mentionToAcknowledge ?? handoffToAcknowledge ?? scheduledToAcknowledge;
  const acknowledgeTarget = scheduledToAcknowledge ? agentRunAnchor : focusId;
  const acknowledgeActivity = mentionToAcknowledge ? api.markMentionRead
    : handoffToAcknowledge ? api.markHandoffRead : api.markPersonalAgentTaskRead;
  const activityCovered = mobileNav || searchOpen || Boolean(accountPanel) || joinOpen || Boolean(deleteTarget) || detailsOpen
    || Boolean(activeReactionTarget) || Boolean(activeProfile)
    || explicitUnread?.visit === route;

  const loadReactionPeople = useCallback(async (channelId: string, messageId: string, signal?: AbortSignal) => {
    try {
      return (await api.reactionPeople(channelId, messageId, signal)).reactions;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      throw error;
    }
  }, [onSignOut]);

  const loadSelectedReactionPeople = useCallback((signal?: AbortSignal) => activeReactionTarget
    ? loadReactionPeople(activeReactionTarget.channelId, activeReactionTarget.messageId, signal)
    : Promise.resolve([]), [activeReactionTarget, loadReactionPeople]);

  const openSearch = useCallback((opener = document.activeElement, recipients?: readonly string[], channelId?: string) => {
    searchOpener.current = opener instanceof HTMLElement ? opener : null;
    setSearchRecipients(recipients);
    setSearchChannelId(channelId);
    setSearchRestore(undefined);
    setSearchOpen(true);
  }, []);

  const closeSearch = useCallback(() => {
    const opener = searchOpener.current;
    setSearchOpen(false);
    setSearchRestore(undefined);
    requestAnimationFrame(() => {
      const fallback = window.matchMedia(phoneLayoutQuery).matches
        ? threadHeading.current ?? conversationHeading.current ?? activityHeading.current ?? savedHeading.current ?? agentHeading.current
        : railSearch.current;
      (opener?.isConnected && opener.getClientRects().length ? opener : fallback)?.focus({ preventScroll: true });
    });
  }, []);

  const directoryReady = Boolean(directory);
  useEffect(() => {
    if (!directoryReady) return;
    function handleShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey
        || (!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      if (!searchOpen && document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (searchOpen) closeSearch();
      else openSearch();
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [directoryReady, searchOpen, openSearch, closeSearch]);

  useEffect(() => {
    refreshActivity();
  }, [activityOpen, selectedLocalId, local.snapshot?.cursor, directory?.profileVersion, refreshActivity]);

  useEffect(() => {
    const next = directory?.profileVersion;
    if (next === undefined || next === profileVersion.current) return;
    const firstLoad = profileVersion.current === undefined;
    profileVersion.current = next;
    if (firstLoad) return;
    local.refresh();
    const controller = new AbortController();
    const edits = profileEdits.current;
    void api.session(controller.signal).then(({ user: updated }) => {
      if (!controller.signal.aborted && edits === profileEdits.current && updated?.id === user.id) onProfileUpdated(updated);
    }).catch(() => {});
    return () => controller.abort();
  }, [directory?.profileVersion, local.refresh, onProfileUpdated, user.id]);

  useEffect(() => {
    if (activityOpen && directory && !route.activityReturn) activityHeading.current?.focus({ preventScroll: true });
  }, [activityOpen, Boolean(directory), route.activityReturn]);

  useEffect(() => {
    if (!savedOpen || !directoryReady) return;
    savedHeading.current?.focus({ preventScroll: true });
    void refreshSaved();
  }, [savedOpen, directoryReady, refreshSaved]);

  useEffect(() => {
    if (personalAgentLink && directory && !personalAgentLink.runId && !route.agentContext) agentHeading.current?.focus({ preventScroll: true });
  }, [personalAgentLink, Boolean(directory), route.agentContext]);

  useEffect(() => {
    if (loadedChannelId && directory && !listedChannel && !emptyDirectMessage) local.refresh();
  }, [directory, loadedChannelId, listedChannel, emptyDirectMessage, local.refresh]);

  const sharedChannel = shared.snapshot?.channel;
  const listedSharedChannel = sharedDirectory?.channels.find(({ id }) => id === sharedLink?.id);
  useEffect(() => {
    if (sharedChannel && listedSharedChannel && (sharedChannel.name !== listedSharedChannel.name
      || sharedChannel.workspaceName !== listedSharedChannel.workspaceName)) refreshSharedDirectory();
  }, [sharedChannel?.name, sharedChannel?.workspaceName, listedSharedChannel?.name, listedSharedChannel?.workspaceName, refreshSharedDirectory]);

  useEffect(() => {
    const target = focusConversation.current;
    const visibleId = target?.kind === "shared" ? shared.snapshot?.channel.id : loadedChannelId;
    const heading = conversationHeading.current;
    if (!target || target.id !== visibleId || !heading || activityOpen || mobileNav || searchOpen) return;
    focusConversation.current = undefined;
    heading.focus({ preventScroll: true });
  }, [loadedChannelId, shared.snapshot?.channel.id, activityOpen, mobileNav, searchOpen]);

  useLayoutEffect(() => {
    const id = directory?.defaultChannelId;
    if (link || !id || window.location.pathname !== "/") return;
    // Keep an open conversation anchored when the workspace default changes.
    const destination = { kind: "channels" as const, id };
    window.history.replaceState(null, "", chatPath(destination));
    setRoute({ link: destination });
  }, [directory?.defaultChannelId, link]);

  useEffect(() => {
    const target = route.link;
    if (!target || target.kind === "activity" || target.kind === "saved" || target.kind === "personal-agent" || target.kind === "channels"
      || target.kind === "shared" || route.knownChannelId) return;
    const controller = new AbortController();
    api.resolveLink(target.kind, target.id, controller.signal).then(({ channelId }) => {
      if (!controller.signal.aborted) setLinkResolution({ route, channelId });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setLinkResolution({ route, error: error instanceof ApiError && [400, 403, 404].includes(error.status) ? "unavailable" : "offline" });
    });
    return () => controller.abort();
  }, [route, linkAttempt, onSignOut]);

  useLayoutEffect(() => {
    const updateLink = () => {
      const next = currentRoute();
      const historyState = window.history.state as ChatHistoryState | null;
      const returnId = historyState?.eldstadSearchReturn;
      const restore = returnId && returnId === searchDestination.current ? searchVisits.current.get(returnId) : undefined;
      searchDestination.current = next.fromSearch;
      setRoute(next);
      setMobileNav(false);
      setSearchRecipients(undefined);
      setSearchRestore(restore);
      setSearchOpen(Boolean(restore));
      setSearchChannelId(undefined);
      setAccountPanel(undefined);
      setJoinOpen(false);
      setDeleteTarget(undefined);
      setActionError("");
      setActionNotice("");
    };
    window.addEventListener("popstate", updateLink);
    return () => window.removeEventListener("popstate", updateLink);
  }, []);

  useLayoutEffect(() => {
    if (searchRestore) return;
    if (route.resumeDraft && !unavailableLink && selectedChannelId
      && draftScope(sharedLink ? "shared" : "local", selectedChannelId, threadId) === route.resumeDraft) return;
    if (focusId) {
      const target = document.getElementById(focusId);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: route.fromActivity ? "start" : centeredAnchor ? "center" : "nearest" });
      return;
    }
    if (!threadId) return;
    if (window.matchMedia(phoneLayoutQuery).matches) backButton.current?.focus({ preventScroll: true });
    else threadHeading.current?.focus({ preventScroll: true });
  }, [focusId, threadId, route, selectedChannelId, sharedLink, unavailableLink, centeredAnchor, searchRestore]);

  useLayoutEffect(() => {
    const anchor = centeredAnchor || activityAnchor;
    if (!anchor) return;
    const attribute = centeredAnchor ? "data-search-target" : "data-activity-target";
    const target = document.getElementById(anchor);
    target?.setAttribute(attribute, "");
    return () => target?.removeAttribute(attribute);
  }, [activityAnchor, centeredAnchor, route]);

  useEffect(() => {
    if (!acknowledgedId || !acknowledgeTarget || activityCovered) return;
    const target = document.getElementById(acknowledgeTarget);
    if (!target) return;
    const id = acknowledgedId;
    const controller = new AbortController();
    let visible = false;
    let requested = false;
    function acknowledge() {
      if (requested || !visible || document.visibilityState !== "visible" || !document.hasFocus() || document.querySelector("dialog:modal")) return;
      requested = true;
      void acknowledgeActivity(id, controller.signal).then(() => {
        if (!controller.signal.aborted) refreshActivity();
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        requested = false;
        if (error instanceof ApiError && error.status === 401) onSignOut();
      });
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRect.height > 0;
      acknowledge();
    });
    observer.observe(target);
    document.addEventListener("visibilitychange", acknowledge);
    document.addEventListener("close", acknowledge, true);
    window.addEventListener("focus", acknowledge);
    window.addEventListener("online", acknowledge);
    return () => {
      // Let the acknowledgement finish after the viewer returns to Activity.
      if (!requested) controller.abort();
      observer.disconnect();
      document.removeEventListener("visibilitychange", acknowledge);
      document.removeEventListener("close", acknowledge, true);
      window.removeEventListener("focus", acknowledge);
      window.removeEventListener("online", acknowledge);
    };
  }, [acknowledgedId, acknowledgeTarget, acknowledgeActivity, activityCovered, route, refreshActivity, onSignOut]);

  useEffect(() => {
    const deletion = focusAfterDelete.current;
    if (!deletion || deleteTarget) return;
    if (deletion.route !== route || status === "unavailable") {
      focusAfterDelete.current = undefined;
      return;
    }
    const { messageId, threadId: parentId, channelId } = deletion.target;
    const remaining = messages?.find(({ id }) => id === messageId);
    if (!messages || (remaining && !remaining.deleted)) return;
    focusAfterDelete.current = undefined;

    if (unavailableLink) {
      const parent = parentId && messages.find(({ id }) => id === parentId);
      const next = parent ? { kind: "threads" as const, id: parent.id }
        : { kind: "channels" as const, id: channelId };
      window.history.replaceState(null, "", chatPath(next));
      setRoute({ link: next, knownChannelId: channelId });
      if (parent) return;
    }

    requestAnimationFrame(() => {
      const placeholder = remaining && document.getElementById(messageAnchor("channel", remaining.id));
      (threadHeading.current ?? placeholder ?? conversationHeading.current)?.focus({ preventScroll: true });
    });
  }, [deleteTarget, messages, route, status, unavailableLink]);

  useEffect(() => {
    if (mobileNav) (activeChannel.current ?? directMessageButton.current)?.focus({ preventScroll: true });
  }, [mobileNav]);

  useEffect(() => {
    const phoneLayout = window.matchMedia(phoneLayoutQuery);
    const onChange = (event: MediaQueryListEvent) => {
      if (!event.matches) setMobileNav(false);
    };
    phoneLayout.addEventListener("change", onChange);
    return () => phoneLayout.removeEventListener("change", onChange);
  }, []);

  function openLink(next: ChatLink | null, channelId?: string,
    { fromActivity, fromSaved, resumeDraft, fromSearch, agentContext }:
    Pick<ChatRoute, "fromActivity" | "fromSaved" | "resumeDraft" | "fromSearch" | "agentContext"> = {}) {
    const path = chatPath(next);
    const samePath = window.location.pathname + window.location.search === path;
    if (samePath && !resumeDraft && !fromSearch && !agentContext) return;
    const preserveVisit = samePath && !fromSearch && !agentContext;
    if (!preserveVisit) {
      const state: ChatHistoryState | null = fromSearch ? { eldstadFromSearch: fromSearch }
        : fromActivity ? { eldstadFromActivity: true } : fromSaved ? { eldstadFromSaved: true }
          : agentContext ? { eldstadAgentContext: agentContext } : null;
      window.history.pushState(state, "", path);
    }
    searchDestination.current = preserveVisit ? route.fromSearch : fromSearch;
    setRoute({ link: next, knownChannelId: channelId, fromActivity: preserveVisit ? route.fromActivity : fromActivity,
      fromSaved: preserveVisit ? route.fromSaved : fromSaved,
      resumeDraft, fromSearch: searchDestination.current, agentContext });
    setSearchOpen(false);
    setSearchRestore(undefined);
    setAccountPanel(undefined);
    setDeleteTarget(undefined);
    setActionError("");
    setActionNotice("");
  }

  function openSearchMessage(id: string, restore: SearchView) {
    const visit = crypto.randomUUID();
    searchVisits.current.set(visit, restore);
    const state = window.history.state as ChatHistoryState | null;
    window.history.replaceState({ ...state, eldstadSearchReturn: visit }, "");
    setMobileNav(false);
    // Even an identical permalink is a distinct visit when its predecessor is a Search overlay.
    openLink({ kind: "messages", id }, undefined, { fromSearch: visit });
  }

  function resumeDraft({ key }: SearchDraft) {
    const target = draftDestinations.get(key);
    if (!target) return;
    const { kind, channelId, threadId } = target;
    const next = kind === "shared" ? { kind: "shared" as const, id: channelId, threadId }
      : threadId ? { kind: "threads" as const, id: threadId } : { kind: "channels" as const, id: channelId };
    focusConversation.current = undefined;
    setPersonalPrompt(undefined);
    setSearchOpen(false);
    setMobileNav(false);
    openLink(next, kind === "local" ? channelId : undefined, { resumeDraft: key });
    if (kind === "local" && directMessages.find(({ id }) => id === channelId)?.direct?.sidebarClosed) reopenDirectMessage(channelId);
  }

  function selectChannel(channelId: string) {
    openLink({ kind: "channels", id: channelId });
    if (mobileNav) closeChannels();
  }

  function selectActivity() {
    openLink({ kind: "activity" });
    setMobileNav(false);
  }

  function openActivityItem(destination: ActivityDestination, key: string, scrollTop: number) {
    window.history.replaceState({ eldstadActivityReturn: { key, scrollTop } }, "");
    openLink(destination, "channelId" in destination ? destination.channelId : undefined, { fromActivity: true });
    setMobileNav(false);
  }

  function selectSaved() {
    openLink({ kind: "saved" });
    setMobileNav(false);
  }

  function openSavedMessage({ messageId, channelId }: SavedMessage) {
    openLink({ kind: "messages", id: messageId }, channelId, { fromSaved: true });
    setMobileNav(false);
  }

  function backToPreviousPage() {
    window.history.back();
  }

  function selectPersonalAgent(runId?: string) {
    setAgentSetupOrigin(undefined);
    setMobileNav(false);
    openLink({ kind: "personal-agent", runId });
  }

  function clearAgentContext() {
    const state: ChatHistoryState = { ...window.history.state };
    delete state.eldstadAgentContext;
    window.history.replaceState(state, "");
    setRoute((current) => ({ ...current, agentContext: undefined }));
  }

  function personalAgentOriginLink(origin: PersonalAgentOrigin) {
    const { kind, channelId, threadId, messageId } = origin;
    const destination: ChatLink = kind === "shared"
      ? { kind: "shared", id: channelId, threadId: messageId === threadId ? undefined : threadId, messageId }
      : messageId ? { kind: "messages", id: messageId }
        : threadId ? { kind: "threads", id: threadId } : { kind: "channels", id: channelId };
    const room = kind === "shared" ? sharedDirectory?.channels.find(({ id }) => id === channelId)
      : [...(directory?.channels ?? []), ...archivedChannels, ...directMessages].find(({ id }) => id === channelId);
    const label = room ? `${"direct" in room && room.direct ? "" : "#"}${room.name}` : origin.label ?? "conversation";
    return { href: chatPath(destination), label, open: () => { setMobileNav(false); openLink(destination, channelId); } };
  }

  async function saveAgentThreadDraft(draft: PersonalAgentWritingDraft) {
    if (!draft.thread) throw new ApiError(409, "This draft no longer has a reply destination.");
    const { channelId, threadId } = draft.thread;
    const scope = draftScope("local", channelId, threadId);
    const localDraft = getDraft(scope);
    if (localDraft.attempt || localDraft.sending || localDraft.attachments.length || localDraft.references?.length
      || (localDraft.text.trim() && localDraft.text !== draft.text)) {
      throw new ApiError(409, "You already have a draft in this thread. Open the thread to finish it first.");
    }
    const result = await personalAgent.saveWritingThreadDraft(draft.id, draft.revision);
    acceptAgentThreadDraft(result.draft);
    setMobileNav(false);
    openLink({ kind: "threads", id: result.thread.threadId }, result.thread.channelId, { resumeDraft: result.draft.scope });
  }

  function resumeAgentSetup() {
    if (!agentSetupOrigin || window.location.pathname !== "/personal-agent") return;
    setAgentSetupOrigin(undefined);
    setPersonalPrompt(agentSetupOrigin);
    personalAgentOriginLink(agentSetupOrigin).open();
  }

  function closeThread() {
    if (sharedLink && status !== "unavailable") openLink({ kind: "shared", id: sharedLink.id });
    else if (selectedLocalId && status !== "unavailable") selectChannel(selectedLocalId);
    else openLink(null);
    if (threadId) requestAnimationFrame(() => document.getElementById(`thread-trigger-${threadId}`)?.focus({ preventScroll: true }));
  }

  function closeChannels() {
    setMobileNav(false);
    requestAnimationFrame(() => (backButton.current ?? channelListButton.current)?.focus({ preventScroll: true }));
  }

  function openSettings(entry: SettingsEntry, opener: HTMLElement | null) {
    settingsOpener.current = opener;
    setAccountPanel(entry);
  }

  function openMemberProfile(person: ChatAuthor, opener: HTMLElement) {
    setProfileTarget({ person, opener, visit: route });
  }

  function renderMemberProfile() {
    if (!activeProfile) return null;
    const { person, opener } = activeProfile;
    const localMember = !person.guest && !person.workspaceName && (!person.kind || person.kind === "person");
    const ownProfile = localMember && person.id === user.id;
    function leaveProfile() {
      setProfileTarget(undefined);
      setDetailsRoute(undefined);
      setReactionTarget(undefined);
    }
    return <MemberProfileCard key={person.id} person={person} opener={opener} allowDetails={localMember} onSessionExpired={onSignOut}
      onClose={() => setProfileTarget(undefined)} onEdit={ownProfile ? () => {
        leaveProfile();
        openSettings({ section: "profile" }, activeReactionTarget?.opener ?? opener);
      } : undefined} onMessage={localMember && !ownProfile ? async (signal) => {
        const { channel } = await api.openDirectMessage(person.id, signal);
        if (signal.aborted) return;
        leaveProfile();
        focusConversation.current = { kind: "channels", id: channel.id };
        setMobileNav(false);
        openLink({ kind: "channels", id: channel.id });
        if (directMessages.find((entry) => entry.id === channel.id)?.direct?.sidebarClosed) reopenDirectMessage(channel.id);
      } : undefined} onOpenOwner={person.owner && !person.workspaceName ? (owner) => openMemberProfile(owner, opener) : undefined} />;
  }

  function closeAccountPanel() {
    const opener = settingsOpener.current;
    setAccountPanel(undefined);
    setSecurityError(undefined);
    setSsoResult(undefined);
    requestAnimationFrame(() => (opener?.isConnected ? opener : accountButton.current)?.focus({ preventScroll: true }));
  }

  async function signOut() {
    if (signOutRequest.current) return;
    signOutRequest.current = true;
    setSigningOut(true);
    setSignOutError("");
    try {
      await clearMentionPushOnSignOut(user.id);
      await api.signOut();
      onSignOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSignOutError(messageForError(error, "Could not sign out. Try again."));
    } finally {
      signOutRequest.current = false;
      setSigningOut(false);
    }
  }

  async function closeDirectMessage(id: string) {
    if (closingDirect) return;
    const path = window.location.pathname + window.location.search;
    setClosingDirect(id);
    setSidebarError("");
    try {
      await api.setDirectMessageSidebarClosed(id, true);
      if (selectedLocalId === id && window.location.pathname + window.location.search === path) openLink(null);
      refreshDirectory();
      requestAnimationFrame(() => directMessageButton.current?.focus({ preventScroll: true }));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSidebarError(messageForError(error, "Could not close this direct message."));
    } finally {
      setClosingDirect(undefined);
    }
  }

  function reopenDirectMessage(id: string) {
    void api.setDirectMessageSidebarClosed(id, false).then(refreshDirectory).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSidebarError(messageForError(error, "Could not put this direct message back in the sidebar."));
    });
  }

  async function send(scope: string, parent: string | null) {
    if (!selectedChannelId) return;
    const draft = getDraft(scope);
    if (!canSendDraft(draft, Boolean(selectedLocalId && !local.snapshot?.channel.sharedWith)) || outgoing.current.has(scope)) return;
    const body = draft.text.trim();
    const leadingSpace = draft.text.length - draft.text.trimStart().length;
    const references = selectedLocalId ? draft.references?.map((reference) => ({
      ...reference, start: reference.start - leadingSpace, end: reference.end - leadingSpace,
    })) : undefined;
    const attempt: SendMessageInput = draft.attempt ?? {
      idempotencyKey: crypto.randomUUID(),
      body,
      threadId: parent,
      ...(draft.attachments.length && { attachmentIds: draft.attachments.map(({ id }) => id) }),
      ...(references?.length && { references }),
    };
    outgoing.current.add(scope);
    updateDraft(scope, (previous) => ({ ...previous, attempt, sending: true, error: undefined }));
    const originalLocation = window.location.pathname + window.location.search;
    try {
      if (sharedLink) await api.sendSharedMessage(selectedChannelId, attempt);
      else {
        const { message } = await api.send(selectedChannelId, attempt);
        if (!parent && message.references?.some(({ kind }) => kind === "agent")
          && window.location.pathname + window.location.search === originalLocation
          && !document.querySelector("dialog[open]")) {
          openLink({ kind: "threads", id: message.id }, selectedChannelId);
        }
      }
      clearDraft(scope);
      refresh();
      if (!sharedLink) refreshActivity();
      if (direct) refreshDirectory();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onSignOut();
        return;
      }
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) refresh();
      const unconfirmed = !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
      const attachmentsNeedReplacing = error instanceof ApiError && error.status === 404
        && Boolean(draft.attempt?.attachmentIds?.length) && !draft.attachments.length;
      updateDraft(scope, (previous) => ({
        ...previous,
        attempt: unconfirmed ? attempt : undefined,
        sending: false,
        error: unconfirmed ? "Could not confirm delivery. Retry to send safely."
          : attachmentsNeedReplacing ? "Could not send these attachments. Add the files again to retry." : error.message,
      }));
    } finally {
      outgoing.current.delete(scope);
    }
  }

  function markRead(scope: string, parent: string | null, through: number, automatic?: boolean) {
    if (!selectedLocalId) return;
    void runChatAction("read:" + scope, () => api.markRead(selectedLocalId, { threadId: parent, through }), {
      error: "Could not mark as read. Try again.", activity: true, quiet: automatic,
    });
  }

  async function runChatAction(key: string, action: () => Promise<unknown>,
    options: { error: string; notice?: string; activity?: boolean; quiet?: boolean; refreshChannel?: boolean }) {
    if (actionRequests.current.has(key)) return;
    actionRequests.current.add(key);
    setActionsInFlight((previous) => [...previous, key]);
    if (!options.quiet) {
      setActionError("");
      setActionNotice("");
    }
    try {
      await action();
      if (options.refreshChannel !== false) refresh();
      if (options.activity) {
        refreshActivity();
        refreshDirectory();
      }
      if (options.notice) setActionNotice(options.notice);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else {
        if (error instanceof ApiError && [403, 404].includes(error.status)) {
          refresh();
          refreshActivity();
        }
        if (!options.quiet) setActionError(messageForError(error, options.error));
      }
    } finally {
      actionRequests.current.delete(key);
      setActionsInFlight((previous) => previous.filter((entry) => entry !== key));
    }
  }

  function setMessageSaved(channelId: string, messageId: string, saved: boolean) {
    return runChatAction("save:" + messageId, async () => {
      await api.setMessageSaved(channelId, messageId, saved);
      await refreshSaved();
    }, {
      error: saved ? "Could not save this message. Try again." : "Could not remove this message from Saved. Try again.",
      notice: saved ? "Message saved." : "Message removed from Saved.",
      refreshChannel: false,
    });
  }

  function renderChannelListButton() {
    const badgeCount = unreadActivityCount + unreadDirectCount;
    const detail = [
      unreadActivityCount ? activityBadgeLabel : "",
      unreadDirectCount ? `${unreadDirectCount} unread direct conversation${unreadDirectCount === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(", ");
    return <button className="icon-button mobile-only open-channels" type="button"
      aria-label={detail ? "Open channel list, " + detail : "Open channel list"} aria-controls="channel-list"
      aria-expanded={mobileNav} ref={channelListButton} onClick={() => setMobileNav(true)}>
      <span className="menu-icon" aria-hidden="true" />
      {badgeCount > 0 && <span className="activity-badge" aria-hidden="true">{badgeCount}</span>}
    </button>;
  }

  function renderSearchButton(location?: "channel" | "thread") {
    const room = location && channel && selectedLocalId === channel.id && visibleChannelIds.has(channel.id) ? channel : undefined;
    const label = room ? `Search in ${direct ? room.name : "#" + room.name}` : "Search";
    return <button type="button" className={room && location === "channel" ? "icon-button" : "icon-button mobile-only"}
      aria-label={label} title={label} aria-haspopup="dialog"
      onClick={(event) => openSearch(event.currentTarget, undefined, room?.id)}>
      <ChatIcon name="search" />
    </button>;
  }

  function renderSearchBack() {
    return <button type="button" className="text-button search-back" aria-label="Back to Search" aria-haspopup="dialog"
      ref={backButton} onClick={backToPreviousPage}>
      <ChatIcon name="chevronLeft" /> Search
    </button>;
  }

  function renderDestinationBack(showSearch = true) {
    if (fromSearch && showSearch) return renderSearchBack();
    return renderScreenBack(showSearch) ?? renderChannelListButton();
  }

  function renderScreenBack(focusable = true) {
    const label = route.fromSaved ? "Saved" : route.fromActivity ? "Activity" : undefined;
    if (!label) return null;
    return <button type="button" className="text-button mobile-only activity-back" aria-label={`Back to ${label}`}
      ref={focusable ? backButton : undefined} onClick={backToPreviousPage}>
      <ChatIcon name="chevronLeft" /> {label}
    </button>;
  }

  function renderRail(unreadChannel?: boolean) {
    const grouped = groupedChannelKeys(groups);
    const selectedGroupKey = sharedLink ? channelGroupKey("shared", sharedLink.id)
      : selectedLocalId ? channelGroupKey("channel", selectedLocalId) : undefined;
    const hasUnread = (channel: ChatChannel) => (channel.id === selectedLocalId ? unreadChannel : undefined) ?? channel.unread ?? false;

    function localRow(channel: ChatChannel) {
      const selected = channel.id === selectedLocalId;
      const unread = hasUnread(channel);
      return <button type="button" className="channel-entry" key={channel.id} aria-current={selected ? "page" : undefined}
        data-unread={unread || undefined}
        ref={selected ? activeChannel : undefined} onClick={() => selectChannel(channel.id)}>
        <span className="channel-entry-mark" title={channel.sharedWith ? `Shared with ${channel.sharedWith}` : undefined}>
          {channel.sharedWith ? <ChatIcon name="link" />
            : channel.visibility === "private" ? <span aria-hidden="true" className="private-lock" /> : <span aria-hidden="true" className="hash">#</span>}
        </span>
        <span className="channel-label" title={channel.name}>{channel.name}</span>
        {draftConversations.has(draftScope("local", channel.id)) && <DraftMarker />}
        {unread && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>}
      </button>;
    }

    function sharedRow(entry: FederationChannel) {
      const selected = entry.id === sharedLink?.id;
      return <button type="button" className="channel-entry" key={entry.id} aria-current={selected ? "page" : undefined}
        ref={selected ? activeChannel : undefined} onClick={() => {
          openLink({ kind: "shared", id: entry.id });
          if (mobileNav) closeChannels();
        }}>
        <span className="channel-entry-mark" title={`Shared from ${entry.workspaceName}`}><ChatIcon name="link" /></span>
        <span className="shared-channel-name">
          <span className="channel-label" title={entry.name}>{entry.name}</span>
          <small className="channel-label" title={entry.workspaceName}>{entry.workspaceName}</small>
        </span>
        {draftConversations.has(draftScope("shared", entry.id)) && <DraftMarker />}
      </button>;
    }

    const groupRows = new Map<string, { content: ReactNode; unread?: boolean }>([
      ...channels.filter(({ id }) => grouped.has(channelGroupKey("channel", id)))
        .map((entry) => [channelGroupKey("channel", entry.id), { content: localRow(entry), unread: hasUnread(entry) }] as const),
      ...sharedChannels.filter(({ id }) => grouped.has(channelGroupKey("shared", id)))
        .map((entry) => [channelGroupKey("shared", entry.id), { content: sharedRow(entry) }] as const),
    ]);
    const ungroupedShared = sharedChannels.filter(({ id }) => !grouped.has(channelGroupKey("shared", id)));
    const workspaceName = workspace?.name ?? "Eldstad";
    return (
      <aside className="rail" id="channel-list" aria-label="Channel list">
        <div className="rail-header">
          <span className="brand-mark" aria-hidden="true" />
          <h2 className="rail-workspace-name" title={workspaceName}>{workspaceName}</h2>
          <button type="button" className="icon-button mobile-only" aria-label="Close channel list" onClick={closeChannels}>×</button>
        </div>
        <div className="rail-tools">
          <button type="button" className="channel-entry rail-search" aria-haspopup="dialog" aria-label="Search" ref={railSearch}
            aria-keyshortcuts="Meta+K Control+K" onClick={(event) => openSearch(event.currentTarget)}>
            <ChatIcon name="search" /><span className="channel-label">Search</span>
            <kbd className="search-shortcut" aria-hidden="true">{/Mac/.test(navigator.userAgent) ? "⌘K" : "Ctrl K"}</kbd>
          </button>
          <button type="button" className="channel-entry" aria-current={activityOpen ? "page" : undefined}
            aria-label={unreadActivityCount ? "Activity, " + activityBadgeLabel : "Activity"} ref={activityOpen ? activeChannel : undefined}
            onClick={selectActivity}>
            <ChatIcon name="inbox" /><span>Activity</span>
            {unreadActivityCount > 0 && <span className="activity-badge" aria-hidden="true">{unreadActivityCount}</span>}
          </button>
          <button type="button" className="channel-entry" aria-current={savedOpen ? "page" : undefined}
            ref={savedOpen ? activeChannel : undefined} onClick={selectSaved}>
            <ChatIcon name="bookmark" /><span>Saved</span>
          </button>
          <button type="button" className="channel-entry" aria-current={personalAgentLink ? "page" : undefined}
            ref={personalAgentLink ? activeChannel : undefined} onClick={() => selectPersonalAgent()}>
            <ChatIcon name="sparkles" /><span className="channel-label" title={personalAgentName}>{personalAgentName}</span>
          </button>
        </div>
        <nav aria-label="Channels" className="channel-nav">
          <div className="channel-nav-heading">
            <h2>Channels</h2>
            <div className="channel-nav-actions">
              {directory
                && <button type="button" className="text-button add-channel" aria-label="Organize channels" title="Organize channels"
                aria-haspopup="dialog" onClick={(event) => openSettings({ section: "channels" }, event.currentTarget)}><ChatIcon name="settings" /></button>}
              {directory?.canCreateChannel && <button type="button" className="text-button add-channel" aria-label="Create channel"
                aria-haspopup="dialog" onClick={(event) => openSettings({ section: "channels", channelView: { kind: "create" } }, event.currentTarget)}>+</button>}
            </div>
          </div>
          <ChannelGroupRows groups={groups} rows={groupRows} collapsedGroups={collapsedGroups} selectedKey={selectedGroupKey}
            currentRef={activeChannel} onToggle={toggleGroup} />
          {channels.filter(({ id }) => !grouped.has(channelGroupKey("channel", id))).map(localRow)}
          {archivedChannels.length > 0 && <details className="archived-channel-list" open={archivedChannels.some(({ id }) => id === selectedLocalId)}>
            <summary>Archived channels</summary>
            {archivedChannels.map(localRow)}
          </details>}
        </nav>
        {(sharedDirectory?.canJoin || ungroupedShared.length > 0) && <nav aria-label="Shared channels" className="channel-nav">
          <div className="channel-nav-heading">
            <h2>Shared channels</h2>
            {sharedDirectory?.canJoin && <button type="button" className="text-button add-channel" aria-label="Join a shared channel"
              title="Join a shared channel" aria-haspopup="dialog" ref={joinButton} onClick={() => setJoinOpen(true)}>+</button>}
          </div>
          {ungroupedShared.map(sharedRow)}
        </nav>}
        {directory?.directMessages && <nav aria-label="Direct messages" className="channel-nav">
          <div className="channel-nav-heading">
            <h2>Direct messages</h2>
            <button type="button" className="text-button add-channel" aria-label="New direct message"
              title="New direct message" aria-haspopup="dialog" ref={directMessageButton}
              onClick={(event) => openSearch(event.currentTarget, [])}>+</button>
          </div>
          {sidebarError && <p className="form-error" role="alert">{sidebarError}</p>}
          {directMessages.filter(({ id, direct }) => !direct?.sidebarClosed && (local.status !== "unavailable" || id !== selectedLocalId)).map((entry) => {
            const selected = entry.id === selectedLocalId;
            return <DismissibleDirectMessage name={entry.name} key={entry.id} pending={Boolean(closingDirect)}
              onDismiss={() => void closeDirectMessage(entry.id)}>
              <button type="button" className="channel-entry direct-message-entry"
                aria-current={selected ? "page" : undefined} data-unread={entry.direct?.unread}
                ref={selected ? activeChannel : undefined} onClick={() => selectChannel(entry.id)}>
                {entry.direct && "participants" in entry.direct ? <GroupAvatar />
                  : <Avatar name={entry.name} avatarId={entry.direct?.avatarId} />}
                <span className="channel-label" title={entry.name}>{entry.name}</span>
                {draftConversations.has(draftScope("local", entry.id)) && <DraftMarker />}
                {entry.direct?.unread && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>}
              </button>
            </DismissibleDirectMessage>;
          })}
        </nav>}
        <div className="account">
          <ActionMenu kind="account" openerRef={accountButton} trigger={<>
            <Avatar name={user.name} avatarId={user.avatarId} own /><strong title={user.name}>{user.name}</strong>
            <ChatIcon name="chevronDown" />
          </>}>{(close) => <>
            <button type="button" aria-haspopup="dialog" disabled={signingOut} onClick={() => {
              close();
              if (accountButton.current) openMemberProfile({ id: user.id, name: user.name, avatarId: user.avatarId }, accountButton.current);
            }}><ChatIcon name="people" /> View profile</button>
            <button type="button" aria-haspopup="dialog" disabled={signingOut} onClick={() => {
              close();
              openSettings({ section: "profile" }, accountButton.current);
            }}><ChatIcon name="settings" /> Settings</button>
            <button type="button" aria-disabled={signingOut} onClick={() => void signOut()}>
              <ChatIcon name="signOut" /> {signingOut ? "Signing out…" : "Sign out"}
            </button>
            {signingOut && <span className="sr-only" role="status">Signing out…</span>}
            {signOutError && <p className="account-menu-error form-error" role="alert">{signOutError}</p>}
          </>}</ActionMenu>
        </div>
      </aside>
    );
  }

  function renderAccountPanel() {
    if (!accountPanel) return null;
    return <AccountSettings entry={accountPanel} user={user} directory={directory} sharedChannels={sharedChannels}
      googleSignIn={googleSignIn} passkeySignIn={passkeySignIn} googleLinkError={securityError}
      demo={demo} signingOut={signingOut} companySsoResult={ssoResult} onSignInOptionsChanged={onSignInOptionsChanged}
      refreshFailed={directoryFailed} onRefresh={refreshDirectory} onSignedOut={onSignOut} onClose={closeAccountPanel}
      onProfileUpdated={(profile) => {
        profileEdits.current += 1;
        onProfileUpdated(profile);
        local.refresh();
        refreshDirectory();
      }} onWorkspaceChanged={() => {
        refreshDirectory();
        local.refresh();
        refreshActivity();
      }} onChannelCreated={(created) => {
        setMobileNav(false);
        selectChannel(created.id);
        refreshDirectory();
      }} onChannelSaved={() => {
        local.refresh();
        refreshDirectory();
      }} onChannelLifecycle={(changed, action) => {
        if (action === "deleted" && changed.id === selectedLocalId) {
          openLink(null);
          setActionNotice("Channel deleted.");
        } else if (changed.id === selectedLocalId) local.refresh();
        refreshDirectory();
        refreshActivity();
      }} onOwnershipTransferred={(previous, result, newOwner) => {
        if (previous.id === localChannel?.id) {
          setOwnershipChange({ route, previous: localChannel, channel: result, newOwnerName: newOwner.name });
          local.refresh();
        }
        refreshDirectory();
      }} />;
  }

  function renderSearch() {
    if (!searchOpen || !directory) return null;
    const channels = [...directory.channels, ...archivedChannels, ...directMessages].filter(({ id }) => local.status !== "unavailable" || id !== selectedLocalId);
    const targets: SearchDestination[] = [];
    for (const room of [...directory.channels, ...archivedChannels]) {
      if (status === "unavailable" && room.id === selectedLocalId) continue;
      const detail = room.archivedAt ? "Archived" : room.sharedWith ? "Shared with " + room.sharedWith : room.visibility === "private" ? "Private channel" : undefined;
      targets.push({ kind: "channel", id: room.id, name: room.name, detail, federated: Boolean(room.sharedWith) });
    }
    for (const room of sharedDirectory?.channels ?? []) {
      if (status === "unavailable" && room.id === sharedLink?.id) continue;
      targets.push({ kind: "shared", id: room.id, name: room.name, detail: room.workspaceName });
    }
    for (const room of directMessages) {
      if (!room.direct || (status === "unavailable" && room.id === selectedLocalId)) continue;
      if ("peerId" in room.direct) targets.push({
        kind: "person", id: room.direct.peerId, name: room.name, avatarId: room.direct.avatarId, conversationId: room.id,
      });
      else targets.push({ kind: "group", id: room.id, name: room.name, detail: "Group DM" });
    }
    return <Search channels={channels} targets={targets} recentKeys={recentKeys} initialRecipients={searchRecipients} viewer={user}
      restore={searchRestore} initialChannelId={searchChannelId}
      drafts={[...draftDestinations.values()]} onOpenDraft={resumeDraft} onClose={closeSearch} onSessionExpired={onSignOut}
      onOpenConversation={(kind, id) => {
        focusConversation.current = { kind, id };
        setSearchOpen(false);
        setMobileNav(false);
        openLink({ kind, id });
        if (kind === "channels" && directMessages.find((entry) => entry.id === id)?.direct?.sidebarClosed) reopenDirectMessage(id);
      }} onOpenMessage={openSearchMessage} />;
  }

  function renderJoinChannel() {
    if (!joinOpen || !sharedDirectory?.canJoin) return null;
    return <JoinSharedChannel onSessionExpired={onSignOut} onClose={() => {
      setJoinOpen(false);
      requestAnimationFrame(() => joinButton.current?.focus({ preventScroll: true }));
    }} onJoined={(joined) => {
      setJoinOpen(false);
      if (mobileNav) closeChannels();
      openLink({ kind: "shared", id: joined.id });
      refreshSharedDirectory();
    }} />;
  }

  if (!directory) {
    return (
      <main className="gate">
        <div className="sign-in">
          <Brand />
          {directoryFailed ? <><p role="alert">Could not load your channels.</p><button className="secondary" onClick={refreshDirectory}>Try again</button></>
            : <p role="status">Opening your channels…</p>}
        </div>
      </main>
    );
  }

  if (activityOpen || savedOpen || personalAgentLink) {
    return (
      <div className={`workspace${mobileNav ? " show-channels" : ""}`} onKeyDown={(event) => {
        if (event.key === "Escape" && mobileNav) closeChannels();
      }}>
        <ResizableColumn pane="sidebar">{renderRail()}</ResizableColumn>
        {personalAgentLink ? <PersonalAgentPage agent={personalAgent} user={user} focusRun={personalAgentLink.runId}
          sidebar={renderDestinationBack()} headingRef={agentHeading} search={renderSearchButton()} sidebarSwipeRef={sidebarSwipeRef}
          originLink={personalAgentOriginLink} onStarted={resumeAgentSetup} onSessionExpired={onSignOut}
          taskChannels={directory?.channels ?? []} onOpenRun={selectPersonalAgent} onSaveThreadDraft={saveAgentThreadDraft}
          agentContext={route.agentContext} onClearAgentContext={clearAgentContext} />
        : <main className="activity" aria-labelledby={savedOpen ? "saved-title" : "activity-title"} ref={sidebarSwipeRef}>
          <header className="section-header activity-header">
            {renderChannelListButton()}
            <div className="section-title">
              {savedOpen ? <h1 id="saved-title" tabIndex={-1} ref={savedHeading}>Saved</h1>
                : <h1 id="activity-title" tabIndex={-1} ref={activityHeading}>Activity</h1>}
            </div>
            {renderSearchButton()}
          </header>
          {savedOpen ? <SavedMessages messages={savedData?.messages ?? []} status={savedFailed ? "error" : savedData ? "ready" : "loading"}
            removing={new Set(actionsInFlight.filter((id) => id.startsWith("save:")).map((id) => id.slice("save:".length)))}
            ownId={user.id} removeError={actionError} onRetry={refreshSaved} onOpen={openSavedMessage}
            onRemove={({ channelId, messageId }) => void setMessageSaved(channelId, messageId, false)} />
          : <ActivityInbox threads={activityThreads} mentions={activityMentions} handoffs={activityHandoffs}
            scheduledTasks={scheduledActivity} agentName={personalAgentName} restore={route.activityReturn}
            failed={activityFailed} onRetry={refreshActivity} ownId={user.id}
            onOpen={openActivityItem} />}
          {savedOpen && <div className="sr-only" role="status">{actionNotice}</div>}
        </main>}
        {renderJoinChannel()}
        {renderSearch()}
        {renderAccountPanel()}
        {renderMemberProfile()}
      </div>
    );
  }

  if (!channel || !messages) {
    const unavailable = status === "unavailable" || resolution?.error === "unavailable";
    const offline = status === "offline" || resolution?.error === "offline";
    const unavailableMessage = link?.kind === "handoffs" ? "This handoff is unavailable."
      : messageLink ? "This conversation link is unavailable." : sharedLink ? "This shared channel is unavailable." : "This channel is unavailable.";
    return (
      <div className={`workspace${mobileNav ? " show-channels" : ""}`} onKeyDown={(event) => {
        if (event.key === "Escape" && mobileNav) closeChannels();
      }}>
        <ResizableColumn pane="sidebar">{renderRail()}</ResizableColumn>
        <main className="channel" ref={sidebarSwipeRef}>
          <header className="section-header">
            {renderDestinationBack()}
            <div className="section-title"><h1>{sharedLink ? "Shared channel" : "Channel"}</h1></div>
            {renderSearchButton()}
          </header>
          {unavailable ? <div className="connection"><p role="alert">{unavailableMessage}</p>
            <button type="button" className="text-button" onClick={() => selectChannel(directory.defaultChannelId)}>Back to channel</button></div>
            : offline ? <div className="connection"><p role="alert">Could not load the channel.</p>
              <button type="button" className="text-button" onClick={() => {
                if (resolution?.error === "offline") {
                  setLinkResolution(undefined);
                  setLinkAttempt((attempt) => attempt + 1);
                } else refresh();
              }}>Try again</button></div>
              : <p className="timeline empty" role="status">Opening your channel…</p>}
        </main>
        {renderJoinChannel()}
        {renderSearch()}
        {renderAccountPanel()}
        {renderMemberProfile()}
      </div>
    );
  }

  const publicOrigin = local.snapshot?.publicOrigin ?? window.location.origin;
  const readPositions = local.snapshot?.readPositions ?? {};
  const pendingMessages = shared.snapshot?.pending ?? [];
  const roots = messages.filter((message) => message.threadId === null);
  const rootIds = new Set(roots.map(({ id }) => id));
  const pendingRoots: FederationPending[] = [];
  const pendingReplies = new Map<string, FederationPending[]>();
  for (const entry of pendingMessages) {
    if (!entry.threadId || !rootIds.has(entry.threadId)) {
      pendingRoots.push(entry);
      continue;
    }
    const thread = pendingReplies.get(entry.threadId);
    if (thread) thread.push(entry);
    else pendingReplies.set(entry.threadId, [entry]);
  }
  const replies = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    if (!message.threadId) continue;
    const thread = replies.get(message.threadId);
    if (thread) thread.push(message);
    else replies.set(message.threadId, [message]);
  }
  const parentMessage = roots.find((message) => message.id === threadId);
  const activeReplies = parentMessage ? replies.get(parentMessage.id) ?? [] : [];
  const followed = parentMessage ? local.snapshot?.followedThreadIds?.includes(parentMessage.id) ?? false : false;
  const firstUnread = (entries: ChatMessage[], scope: string) => sharedLink ? undefined
    : entries.find((message) => !message.deleted && message.author.id !== user.id && message.sequence > (readPositions[scope] ?? 0));
  const unreadChannel = firstUnread(roots, channel.id);
  const autoReadScope = parentMessage?.id ?? channel.id;
  const autoRead = !sharedLink && !mobileNav && !unavailableLink && !searchOpen
    && !accountPanel && !joinOpen && !deleteTarget && !detailsOpen && !activeReactionTarget && !activeProfile
    && !(explicitUnread?.visit === route && explicitUnread.scope === autoReadScope);
  const sharedWith = local.snapshot?.channel.sharedWith;
  const archived = Boolean(!sharedLink && local.snapshot?.channel.archivedAt);
  const canAskAgent = Boolean(personalAgent.data?.available && !archived);
  const pinsSupported = Boolean(selectedLocalId && !direct && !sharedWith);
  const pins = pinsSupported && detailsOpen ? messages.filter((message) => message.pinnedAt && !message.deleted)
    .sort((first, second) => second.pinnedAt!.localeCompare(first.pinnedAt!) || second.sequence - first.sequence) : undefined;
  const attachmentChannelId = selectedLocalId;
  const allowAttachments = Boolean(attachmentChannelId && !sharedWith);
  const sharingLabel = shared.snapshot ? `Shared from ${shared.snapshot.channel.workspaceName}`
    : sharedWith ? `Shared with ${sharedWith}` : "";
  const channelSharing = shared.snapshot
    ? { workspace: shared.snapshot.channel.workspaceName, direction: "incoming" as const }
    : sharedWith ? { workspace: sharedWith, direction: "outgoing" as const } : undefined;
  const channelDetail = direct ? "" : [channel.description, sharingLabel].filter(Boolean).join(" · ");
  const channelUrl = new URL(chatPath({ kind: sharedLink ? "shared" : "channels", id: channel.id }), publicOrigin).href;
  const conversationName = direct ? channel.name : "#" + channel.name;
  const privateChannel = !direct && !sharedLink && channel.visibility === "private";
  const offlineNotice = shared.snapshot?.offline
    ? "The other workspace is unreachable. New messages will be queued." : "Connection lost. Reconnecting…";

  async function retrySharedDelivery(idempotencyKey: string, signal: AbortSignal) {
    if (!sharedLink) return;
    try {
      await api.retrySharedMessage(sharedLink.id, idempotencyKey, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof ApiError && error.status === 401) {
        onSignOut();
        return;
      }
      throw error;
    } finally {
      if (!signal.aborted) shared.refresh();
    }
  }

  function composer(parent: string | null, label: string, placeholder: string) {
    const channelId = channel?.id;
    if (!channelId) return null;
    if (archived) return <p className="archived-channel-notice">This channel is archived.</p>;
    const origin: PersonalAgentOrigin = { kind: sharedLink ? "shared" : "local", channelId, threadId: parent ?? undefined };
    const scope = draftScope(origin.kind, channelId, parent);
    const draft = drafts[scope] ?? EMPTY_DRAFT;
    const feedback = personalDraftFeedback?.scope === scope ? personalDraftFeedback : undefined;
    const privateOpen = personalAgent.data?.available && sameAgentOrigin(personalPrompt, origin);
    const recentRun = [...(personalAgent.data?.runs ?? [])].reverse().find((run) => sameAgentOrigin(run.origin, origin));
    const preview = recentRun && !usedAgentRuns.has(recentRun.id) ? recentRun : undefined;

    function startPrompt() {
      setPersonalDraftFeedback(undefined);
      if (personalAgent.data?.agent) setPersonalPrompt(origin);
      else {
        selectPersonalAgent();
        setAgentSetupOrigin(origin);
      }
    }

    function closePrompt() {
      setPersonalPrompt((current) => sameAgentOrigin(current, origin) ? undefined : current);
    }

    function useAsDraft(answer: string) {
      if (!preview) return;
      const current = getDraft(scope);
      if (current.sending || current.attempt) return;
      const next = current.text.trim() ? `${current.text}\n\n${answer}` : answer;
      if (next.length > personalAgentQuestionLimit) {
        setPersonalDraftFeedback({ scope, error: "This reply doesn’t fit in the draft. Copy the part you want from the private chat." });
        return;
      }
      updateDraft(scope, (previous) => ({ ...previous, text: next, error: undefined }));
      setUsedAgentRuns((previous) => new Set([...previous, preview.id]));
      setPersonalDraftFeedback({ scope, message: "Draft added. You can edit it before sending." });
    }

    return <Fragment key={scope}>
      {preview && !privateOpen && <PersonalAgentPreview run={preview} name={personalAgentName}
        allowDraft={!draft.sending && !draft.attempt} draftError={feedback?.error} onUseDraft={useAsDraft}
        onOpen={() => selectPersonalAgent(preview.id)} onDecision={personalAgent.decide} onRevise={personalAgent.revise}
        onRunChange={personalAgent.changeRun} />}
      {privateOpen ? <PersonalAgentComposer label="Private question for your agent" placeholder="Help me write a reply…"
        context={`Asking ${personalAgentName} privately in ${conversationName}`} focus onCancel={closePrompt}
        onAsk={async (question, key) => { await personalAgent.ask(question, key, origin); closePrompt(); }}
        onSessionExpired={onSignOut} />
      : <Composer label={label} placeholder={placeholder} draft={draft}
        reply={parent !== null} allowAttachments={allowAttachments} onSend={() => {
          if (feedback) setPersonalDraftFeedback(undefined);
          void send(scope, parent);
        }}
        channelId={selectedLocalId} onSessionExpired={onSignOut} draftNotice={feedback?.message} conflict={syncState(scope)?.conflict}
        onResolveDraft={(useOtherDevice) => resolveDraft(scope, useOtherDevice)}
        focusAtEnd={route.resumeDraft === scope ? route : Boolean(feedback?.message)}
        personalAgent={personalAgent.data?.available ? { name: personalAgentName, onSelect: startPrompt } : undefined}
        onChange={(text, references) => {
          if (feedback) setPersonalDraftFeedback(undefined);
          updateDraft(scope, (previous) => ({ ...previous, text, references, error: undefined }));
        }}
        onAdd={(files) => { if (allowAttachments) addAttachments(scope, channelId, files); }}
        onRemove={(id) => removeAttachment(scope, channelId, id)}
        onRetry={(id) => { if (allowAttachments) retryAttachment(scope, channelId, id); }} />}
    </Fragment>;
  }

  function openThread(rootId: string) {
    if (!channel) return;
    if (sharedLink) openLink({ kind: "shared", id: channel.id, threadId: rootId });
    else openLink({ kind: "threads", id: rootId }, channel.id);
  }

  function reactTo(message: ChatMessage, emoji: MessageReactionEmoji, reacted: boolean) {
    if (!selectedLocalId) return;
    void runChatAction("react:" + message.id, () => api.react(selectedLocalId, message.id, emoji, reacted),
      { error: "Could not update the reaction. Try again." });
  }

  async function saveMessageEdit(messageId: string, edit: EditMessageInput) {
    if (!selectedLocalId) throw new Error("This message cannot be edited here.");
    try {
      const { message } = await api.editMessage(selectedLocalId, messageId, edit);
      local.refresh();
      return message;
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) onSignOut();
        else if ([403, 404, 409].includes(error.status)) local.refresh();
      }
      throw error;
    }
  }

  async function deleteMessage(target: DeleteTarget) {
    try {
      await api.deleteMessage(target.channelId, target.messageId);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) onSignOut();
        else if ([403, 404].includes(error.status)) local.refresh();
      }
      throw error;
    }
    focusAfterDelete.current = { target, route };
    setDeleteTarget((current) => current === target ? undefined : current);
    setActionNotice("Message deleted.");
    local.refresh();
    refreshActivity();
    refreshDirectory();
  }

  function askAgent(threadId: string, messageId?: string) {
    if (!channel) return;
    const origin: PersonalAgentOrigin = { kind: sharedLink ? "shared" : "local", channelId: channel.id, threadId, messageId, surface: "chat" };
    setAgentSetupOrigin(undefined);
    setMobileNav(false);
    openLink({ kind: "personal-agent" }, undefined, { agentContext: origin });
  }

  function renderMessageControls(message: ChatMessage, onEdit?: () => void, inThread = false) {
    const permalink = sharedLink
      ? chatPath({ kind: "shared", id: sharedLink.id, threadId: message.threadId ?? undefined, messageId: message.id })
      : "/messages/" + encodeURIComponent(message.id);
    const scopeId = message.threadId ?? channel?.id;
    const scope = "read:" + scopeId;
    const markUnread = selectedLocalId && scopeId && message.author.id !== user.id ? () => {
      if (scopeId === autoReadScope) setExplicitUnread({ visit: route, scope: scopeId });
      void runChatAction(scope, () => api.markUnread(selectedLocalId, message.id), {
        error: "Could not mark as unread. Try again.", notice: "Marked unread.", activity: true,
      });
    } : undefined;
    const onDelete = selectedLocalId && !archived && canChangeMessage(message, user.id) ? () => {
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      setActionNotice("");
      setDeleteTarget({ messageId: message.id, threadId: message.threadId, channelId: selectedLocalId, opener });
    } : undefined;
    const onReply = inThread || archived ? undefined : () => openThread(message.id);
    const onAskAgent = canAskAgent && !message.deleted && !message.handoff ? () => askAgent(message.threadId ?? message.id, message.id) : undefined;
    const pinKey = "pin:" + message.id;
    const saved = savedMessageIds.has(message.id);
    const onTogglePin = pinsSupported && selectedLocalId && !archived && !message.deleted ? () => {
      const pinned = !message.pinnedAt;
      void runChatAction(pinKey, () => api.setMessagePinned(selectedLocalId, message.id, pinned), {
        error: pinned ? "Could not pin this message. Try again." : "Could not unpin this message. Try again.",
        notice: pinned ? "Message pinned." : "Message unpinned.",
      });
    } : undefined;
    const replyTrigger = onReply && channel && !replies.get(message.id)?.length && !pendingReplies.get(message.id)?.length
      && !draftDestinations.has(draftScope(sharedLink ? "shared" : "local", channel.id, message.id))
      ? { id: `thread-trigger-${message.id}`, expanded: parentMessage?.id === message.id } : undefined;
    return <MessageControls key={message.id} url={new URL(permalink, publicOrigin).href} reactions={message.reactions ?? []}
      disabled={actionsInFlight.includes("react:" + message.id)} unreadDisabled={actionsInFlight.includes(scope)}
      pinned={Boolean(message.pinnedAt)} pinDisabled={actionsInFlight.includes(pinKey)} onTogglePin={onTogglePin}
      saved={saved} saveDisabled={actionsInFlight.includes("save:" + message.id)}
      onToggleSave={selectedLocalId && !message.deleted ? () => void setMessageSaved(selectedLocalId, message.id, !saved) : undefined}
      onReaction={selectedLocalId && !archived ? (emoji, reacted) => reactTo(message, emoji, reacted) : undefined}
      onViewReactions={selectedLocalId && message.reactions?.length ? (opener) => {
        setReactionTarget({ channelId: selectedLocalId, messageId: message.id, opener, visit: route });
      } : undefined}
      onMarkUnread={markUnread} onReply={onReply} replyTrigger={replyTrigger} onEdit={onEdit} onDelete={onDelete} onAskAgent={onAskAgent} />;
  }

  function renderReactions(message: ChatMessage) {
    if (message.deleted) return null;
    return <ReactionList reactions={message.reactions ?? []} disabled={archived || actionsInFlight.includes("react:" + message.id)}
      loadPeople={selectedLocalId ? (signal) => loadReactionPeople(selectedLocalId, message.id, signal) : undefined}
      onReaction={(emoji, reacted) => reactTo(message, emoji, reacted)} />;
  }

  return (
    <div className={`workspace${parentMessage ? " has-thread" : ""}${mobileNav ? " show-channels" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (mobileNav) closeChannels();
        else if (threadId) closeThread();
      }}>
      <ResizableColumn pane="sidebar">{renderRail(Boolean(unreadChannel))}</ResizableColumn>
      <main className="channel" ref={sidebarSwipeRef}>
        <header className={direct ? "section-header" : "section-header room-header"}>
          {renderDestinationBack(!parentMessage)}
          <div className="section-title">
            <h1 className={direct || privateChannel || sharedLink || channel.sharedWith ? "conversation-title" : undefined} title={direct ? undefined : channel.name}
              tabIndex={-1} ref={conversationHeading}>
              {groupParticipants ? <GroupAvatar /> : direct ? <Avatar name={channel.name} avatarId={directAvatarId} />
                : sharedLink || channel.sharedWith ? <span className="federated-mark" title="Shared channel"><ChatIcon name="link" />
                  <span className="sr-only">Shared channel </span></span> : privateChannel ? <>
                <span className="private-lock" aria-hidden="true" title="Private channel" />
                <span className="sr-only">Private channel </span>
              </> : <span className="hash"># </span>}
              {groupParticipants ? <span className="group-conversation-name" title={channel.name}>{channel.name}</span>
                : direct ? channel.name : <span className="channel-title-name">{channel.name}</span>}
            </h1>
            {groupParticipants && <GroupParticipants key={channel.id} participants={groupParticipants} ownId={user.id}
              onAddPeople={(recipients, opener) => openSearch(opener, recipients)} />}
            {channelDetail && <p title={channelDetail}>{channelDetail}</p>}
          </div>
          {renderSearchButton("channel")}
          {!direct && <button type="button" className="icon-button" aria-label="Channel details" aria-haspopup="dialog"
            ref={channelDetailsButton} onClick={() => setDetailsRoute(route)}><ChatIcon name="info" /></button>}
          {!direct && <div className="channel-actions">
            <ActionMenu key={channel.id} kind="channel" openerRef={channelMenuButton}>{(close) => <>
              <CopyLinkAction url={channelUrl} target="channel" />
              {(channel.canManageSettings || channel.canShare) && <button type="button" aria-haspopup="dialog" onClick={() => {
                close();
                openSettings({ section: "channels", channelView: { kind: "details", id: channel.id } }, channelMenuButton.current);
              }}><ChatIcon name="edit" /> Channel settings</button>}
            </>}</ActionMenu>
          </div>}
        </header>
        {status === "offline" && <div className="connection" role="status"><span>{offlineNotice}</span><button type="button" className="text-button" onClick={refresh}>Retry</button></div>}
        {currentOwnershipChange?.channel.id === channel.id && currentOwnershipChange.newOwnerName && <div className="connection">
          <p className="channel-ownership-notice">{currentOwnershipChange.newOwnerName} now owns #{channel.name}.</p>
          <button type="button" className="text-button" aria-label="Dismiss ownership notice" onClick={() => {
            setOwnershipChange({ ...currentOwnershipChange, newOwnerName: undefined });
            channelMenuButton.current?.focus({ preventScroll: true });
          }}>Dismiss</button>
        </div>}
        {actionError && <p className="connection" role="alert">{actionError}</p>}
        {unavailableLink && (status !== "offline" || !sharedLink) && <div className="connection"><p role="alert">{messageLink?.kind === "handoffs" ? "This handoff is unavailable." : "This conversation link is unavailable."}</p>
          <button type="button" className="text-button" onClick={closeThread}>Back to channel</button></div>}
        <Timeline key={channel.id} scope="channel" messages={roots} ownId={user.id} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId} firstUnread={unreadChannel?.id}
          activeThreadId={parentMessage?.id}
          onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}
          autoRead={autoRead && !parentMessage} readPosition={readPositions[channel.id] ?? 0} readVisit={route} offline={status === "offline"}
          emptyLabel={shared.snapshot?.offline ? "Messages will load when the other workspace reconnects." : "Start the conversation."}
          pending={pendingRoots} sharedOffline={shared.snapshot?.offline}
          onRetryDelivery={sharedLink ? retrySharedDelivery : undefined}
          markingRead={actionsInFlight.includes("read:" + channel.id)} onRead={(through, automatic) => markRead(channel.id, null, through, automatic)}
          renderControls={renderMessageControls} onSaveEdit={selectedLocalId && !archived ? saveMessageEdit : undefined} onOpenChannel={selectChannel}
          renderActions={(message) => {
            const entries = replies.get(message.id) ?? [];
            const queuedReplies = pendingReplies.get(message.id);
            const deliveryIssue = parentMessage?.id !== message.id
              && queuedReplies?.some((entry) => entry.status === "rejected" || entry.delayed || shared.snapshot?.offline);
            const unread = sharedLink ? 0 : entries.filter((reply) => !reply.deleted && reply.author.id !== user.id
              && reply.sequence > (readPositions[message.id] ?? 0)).length;
            const count = entries.length;
            const threadDraft = draftDestinations.get(draftScope(sharedLink ? "shared" : "local", channel.id, message.id));
            const { people, latest } = threadReplyPreview(entries);
            const lastReply = latest && new Date(latest);
            const lastReplyLabel = lastReply && (lastReply.toDateString() === new Date().toDateString()
              ? time.format(lastReply) : dateTime.format(lastReply));
            return <div className="message-thread-details">
              {renderReactions(message)}
              {(count > 0 || threadDraft || (!archived && queuedReplies?.length)) ? <button type="button" id={`thread-trigger-${message.id}`} className="thread-trigger"
                aria-controls={parentMessage?.id === message.id ? "thread-view" : undefined}
                aria-expanded={parentMessage?.id === message.id} onClick={() => threadDraft ? resumeDraft(threadDraft) : openThread(message.id)}>
                {people.length > 0 && <span className="thread-reply-people" aria-hidden="true">
                  {people.map((author) => <span key={JSON.stringify([author.workspaceName, author.kind, author.id])} title={author.name}>
                    <Avatar name={author.name} avatarId={author.workspaceName ? undefined : author.avatarId}
                      own={(author.owner?.id ?? author.id) === user.id && !author.workspaceName} kind={author.kind} />
                  </span>)}
                </span>}
                <span>{count ? `${count} ${count === 1 ? "reply" : "replies"}` : threadDraft ? "Resume draft" : "Open thread"}</span>
                {threadDraft && count > 0 && <DraftMarker />}
                {people.length > 0 && <span className="sr-only">From {people.map(({ name }) => name).join(", ")}</span>}
                {unread > 0 && <span className="new-count">{unread} new</span>}
                {deliveryIssue && <span className="new-count thread-delivery-warning">Delivery issue</span>}
                {lastReplyLabel ? <time className="thread-reply-time" dateTime={latest}>Last reply {lastReplyLabel}</time>
                  : <span aria-hidden="true">›</span>}
              </button> : null}
            </div>;
          }} />
        {composer(null, groupParticipants ? "Message group" : direct ? `Message ${channel.name}` : "Message to channel",
          groupParticipants ? "Message group" : `Message ${conversationName}`)}
      </main>
      {parentMessage && (
        <ResizableColumn pane="thread">
          <section className="thread" id="thread-view" aria-labelledby="thread-title" ref={sidebarSwipeRef}>
            <header className="section-header thread-header">
              {fromSearch ? renderSearchBack() : renderScreenBack() ?? <button type="button" className="text-button mobile-only" ref={backButton}
                onClick={closeThread}>
                ← Back to {groupParticipants ? "conversation" : conversationName}
              </button>}
              <div className="section-title">
                <h2 id="thread-title" tabIndex={-1} ref={threadHeading}>Thread</h2>
                <p>{direct ? `With ${conversationName}` : `In ${conversationName}`}</p>
              </div>
              <div className="thread-tools">
                {renderSearchButton("thread")}
                {selectedLocalId && !archived && <button type="button" className="follow-thread" aria-pressed={followed}
                  disabled={actionsInFlight.includes("follow:" + parentMessage.id)} onClick={() => void runChatAction("follow:" + parentMessage.id,
                    () => api.followThread(parentMessage.id, !followed), { error: "Could not update this thread. Try again.", activity: true })}>
                  <ChatIcon name="bell" /> {followed ? "Following" : "Follow"}
                </button>}
                {canAskAgent && <ActionMenu key={parentMessage.id} kind="thread">{(close) =>
                  <button type="button" onClick={() => { close(); askAgent(parentMessage.id); }}>
                    <ChatIcon name="sparkles" /> Ask Agent
                  </button>}</ActionMenu>}
                <button type="button" className="icon-button desktop-only" aria-label="Close thread" onClick={closeThread}><ChatIcon name="close" /></button>
              </div>
            </header>
            {status === "offline" && <div className="connection mobile-only" role="status">{offlineNotice}</div>}
            {actionError && <p className="connection mobile-only" role="alert">{actionError}</p>}
            <Timeline key={parentMessage.id} scope="thread" messages={activeReplies} ownId={user.id} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId} emptyLabel="No replies yet."
              threadParent={<Message message={parentMessage} ownId={user.id} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId}
                anchor={messageAnchor("thread", parentMessage.id)} controls={(onEdit) => renderMessageControls(parentMessage, onEdit, true)}
                onSaveEdit={selectedLocalId && !archived ? saveMessageEdit : undefined} onOpenChannel={selectChannel}
                onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}>
                {renderReactions(parentMessage)}</Message>}
              onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}
              autoRead={autoRead} readPosition={readPositions[parentMessage.id] ?? 0} readVisit={route} offline={status === "offline"}
              pending={pendingReplies.get(parentMessage.id)} sharedOffline={shared.snapshot?.offline}
              onRetryDelivery={sharedLink ? retrySharedDelivery : undefined}
              firstUnread={firstUnread(activeReplies, parentMessage.id)?.id} markingRead={actionsInFlight.includes("read:" + parentMessage.id)}
              renderControls={(message, onEdit) => renderMessageControls(message, onEdit, true)} renderActions={renderReactions}
              onSaveEdit={selectedLocalId && !archived ? saveMessageEdit : undefined} onOpenChannel={selectChannel}
              onRead={(through, automatic) => markRead(parentMessage.id, parentMessage.id, through, automatic)} />
            {selectedLocalId && !direct && <ThreadAgentRuns key={`${selectedLocalId}:${parentMessage.id}`}
              channelId={selectedLocalId} threadId={parentMessage.id} latestMessageId={activeReplies.at(-1)?.id ?? parentMessage.id}
              onSessionExpired={onSignOut} />}
            {composer(parentMessage.id, "Reply to thread", "Reply to thread")}
          </section>
        </ResizableColumn>
      )}
      {renderJoinChannel()}
      {renderSearch()}
      {renderAccountPanel()}
      {detailsOpen && !direct && <ChannelDetails channel={channel} workspace={directory.workspace.name} sharing={channelSharing}
        url={channelUrl} onOpenProfile={openMemberProfile} onSessionExpired={onSignOut} pins={pins} onOpenPin={(id) => {
          setDetailsRoute(undefined);
          const destination = { kind: "messages" as const, id };
          if (window.location.pathname + window.location.search === chatPath(destination)) setRoute({ ...route });
          else openLink(destination, selectedLocalId);
        }} onClose={() => {
          setDetailsRoute(undefined);
          requestAnimationFrame(() => channelDetailsButton.current?.focus({ preventScroll: true }));
        }} />}
      {activeReactionTarget && <MessageReactionsDialog opener={activeReactionTarget.opener} loadPeople={loadSelectedReactionPeople}
        onClose={() => setReactionTarget(undefined)} onOpenProfile={openMemberProfile} />}
      {renderMemberProfile()}
      {deleteTarget && <DeleteMessageDialog
        hasReplies={Boolean(replies.get(deleteTarget.messageId)?.length)} onConfirm={() => deleteMessage(deleteTarget)}
        onCancel={() => {
          const { opener } = deleteTarget;
          setDeleteTarget(undefined);
          requestAnimationFrame(() => {
            (opener?.isConnected ? opener : threadHeading.current ?? conversationHeading.current)?.focus({ preventScroll: true });
          });
        }} />}
      <div className="sr-only" role="status">{actionNotice}</div>
    </div>
  );
}
