import { Fragment, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ChatMessage, FederationPending } from "@eldstad/protocol";
import { messageForError } from "./api";
import { ChatIcon } from "./chat-icons";
import { Message, messageAnchor } from "./chat-message";
import type { OpenMemberProfile, RemoveLinkPreview, SaveMessageEdit } from "./chat-message";
import type { ChatRoute } from "./chat-navigation";
import { relativeCalendarDay } from "./clock-format";
import type { localCalendarDays } from "./clock-format";
import type { TimelinePosition } from "./conversation-cache";
import { continuesMessageGroup, distanceFromTimelineEnd, observeTimelineViewport } from "./conversation-timeline";
import "./conversation-timeline.css";
import { MessageText } from "./message-text";
import { messageRowKey, replyDivider } from "./optimistic-send";
import type { OptimisticMessage } from "./optimistic-send";
import { useTimeFormatters } from "./time-format";

type TimelineHistory = {
  earlier: boolean;
  newer: boolean;
  busy: boolean;
  error: boolean;
  load: (direction: "before" | "after" | "latest") => Promise<boolean>;
};

export function splitConversationMessages(messages: ChatMessage[], pendingMessages: FederationPending[]) {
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
  return { roots, replies, pendingRoots, pendingReplies };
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

export function Timeline({
  scope, messages, ownId, publicOrigin, attachmentChannelId, firstUnread, onRead, markingRead, emptyLabel, renderActions, renderControls,
  onSaveEdit, onRemoveLinkPreview, onOpenChannel, onOpenProfile, onSessionExpired, pending = [], sharedOffline = false, onRetryDelivery, autoRead, readPosition, readVisit, offline,
  threadParent, activeThreadId, history, replyCount, position, onPositionChange, calendarDays,
  optimistic = [], onRetrySend, onDiscardSend,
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
  calendarDays: ReturnType<typeof localCalendarDays>;
  offline: boolean;
  emptyLabel: ReactNode;
  threadParent?: ReactNode;
  activeThreadId?: string;
  history?: TimelineHistory;
  position?: TimelinePosition;
  onPositionChange?: (position: TimelinePosition | undefined) => void;
  replyCount?: number;
  renderActions?: (message: ChatMessage) => ReactNode;
  renderControls?: (message: ChatMessage, onEdit?: () => void) => ReactNode;
  onSaveEdit?: SaveMessageEdit;
  onRemoveLinkPreview?: RemoveLinkPreview;
  onOpenChannel?: (id: string) => void;
  onOpenProfile: OpenMemberProfile;
  onSessionExpired: () => void;
  pending?: FederationPending[];
  optimistic?: OptimisticMessage[];
  onRetrySend?: (entry: OptimisticMessage) => void;
  onDiscardSend?: (entry: OptimisticMessage) => void;
  sharedOffline?: boolean;
  onRetryDelivery?: (id: string, signal: AbortSignal) => Promise<void>;
}) {
  const list = useRef<HTMLDivElement>(null);
  const { date: formatDate, relativeDate } = useTimeFormatters();
  const jumpButton = useRef<HTMLButtonElement>(null);
  const [showJump, setShowJump] = useState(false);
  // Keep local sends in the render list only. Placeholder sequences must never advance a read cursor or page boundary.
  const outgoing: ChatMessage[] = optimistic.map(({ attempt, author, createdAt }) => ({
    id: `sending-${attempt.idempotencyKey}`, clientSendId: attempt.idempotencyKey, author, createdAt, sequence: 0,
    body: attempt.body, threadId: attempt.threadId, references: attempt.references,
  }));
  const rows = outgoing.length ? [...messages, ...outgoing] : messages;
  const lastMessage = pending.at(-1)?.idempotencyKey ?? rows.at(-1)?.id;
  const positioned = useRef(false);
  const initialUnread = useRef(firstUnread);
  const initialPosition = useRef(position);
  const stickToEnd = useRef(true);
  const prepend = useRef<{ id: string; top: number; visit: ChatRoute; focus: boolean }>(undefined);
  const jumpToEnd = useRef<{ visit: ChatRoute; focus: boolean }>(undefined);
  const lastSequence = messages.at(-1)?.sequence;
  const readProgress = useRef({ visit: readVisit, position: readPosition, heldUnread: false, attempted: undefined as number | undefined });

  const updateJump = useCallback((element: HTMLDivElement) => {
    const visible = element.clientHeight > 0 && distanceFromTimelineEnd(element) > 120;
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
    const saved = !positioned.current ? initialPosition.current : undefined;
    const anchor = saved && document.getElementById(saved.anchorId);
    if (!positioned.current && initialUnread.current) {
      const marker = element.querySelector(".unread-line");
      if (marker) {
        element.scrollTop += marker.getBoundingClientRect().top - element.getBoundingClientRect().top - 16;
      }
    } else if (saved && anchor && element.contains(anchor)) {
      element.scrollTop += anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset;
    } else if (stickToEnd.current && (positioned.current || scope === "channel")) {
      element.scrollTop = element.scrollHeight;
    }
    positioned.current = true;
    stickToEnd.current = distanceFromTimelineEnd(element) < 64;
  }, [lastMessage, scope]);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element || !onPositionChange) return;
    let timer: number | undefined;
    const save = () => {
      timer = undefined;
      if (!element.clientHeight) return;
      if (distanceFromTimelineEnd(element) < 64) return onPositionChange(undefined);
      const top = element.getBoundingClientRect().top;
      const anchor = Array.from(element.querySelectorAll(":scope > .timeline-content > article[id]")).find((child) => child.getBoundingClientRect().bottom > top);
      if (anchor) onPositionChange({ anchorId: anchor.id, offset: Math.round(anchor.getBoundingClientRect().top - top) });
    };
    const scroll = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(save, 200);
    };
    element.addEventListener("scroll", scroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", scroll);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        save();
      }
    };
  }, [onPositionChange]);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element || history?.busy) return;
    const anchor = prepend.current;
    if (anchor) {
      prepend.current = undefined;
      if (anchor.visit === readVisit) {
        const message = document.getElementById(messageAnchor(scope, anchor.id));
        if (message) {
          element.scrollTop += message.getBoundingClientRect().top - anchor.top;
          if (anchor.focus && !history?.earlier) message.focus({ preventScroll: true });
        }
      }
    }
    const jump = jumpToEnd.current;
    if (jump && (!history?.newer || jump.visit !== readVisit)) {
      jumpToEnd.current = undefined;
      if (jump.visit === readVisit) {
        stickToEnd.current = true;
        element.scrollTop = element.scrollHeight;
        if (jump.focus) {
          const latest = lastMessage && document.getElementById(messageAnchor(scope, lastMessage));
          (latest || element).focus({ preventScroll: true });
        }
      }
    }
  }, [history?.busy, history?.earlier, history?.newer, lastMessage, messages, readVisit, scope]);

  useLayoutEffect(() => {
    if (list.current) updateJump(list.current);
  }, [messages, pending, optimistic, updateJump]);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    return observeTimelineViewport(element, () => {
      if (element.clientHeight) stickToEnd.current = distanceFromTimelineEnd(element) < 64;
      updateJump(element);
    });
  }, [lastMessage, updateJump]);

  const checkReadPosition = useEffectEvent((element: HTMLDivElement) => {
    const progress = readProgress.current;
    if (!element.clientHeight || document.visibilityState !== "visible" || !document.hasFocus() || document.querySelector("dialog:modal")) return;
    if (distanceFromTimelineEnd(element) > 2) {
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
    if (history?.newer) {
      const jump = { visit: readVisit, focus: document.activeElement === jumpButton.current };
      jumpToEnd.current = jump;
      void history.load("latest").then((loaded) => {
        if (!loaded && jumpToEnd.current === jump) jumpToEnd.current = undefined;
      });
      return;
    }
    stickToEnd.current = true;
    element.scrollTop = element.scrollHeight;
    if (document.activeElement === jumpButton.current) {
      const latest = !pending.length && lastMessage ? document.getElementById(messageAnchor(scope, lastMessage)) : undefined;
      (latest ?? element).focus({ preventScroll: true });
    }
    updateJump(element);
  }

  function loadHistory(direction: "before" | "after", button: HTMLButtonElement) {
    if (!history) return;
    stickToEnd.current = false;
    const first = messages[0];
    const element = first && document.getElementById(messageAnchor(scope, first.id));
    const anchor = direction === "before" && element && {
      id: first.id, top: element.getBoundingClientRect().top, visit: readVisit, focus: document.activeElement === button,
    };
    if (anchor) prepend.current = anchor;
    void history.load(direction).then((loaded) => {
      if (!loaded && prepend.current === anchor) prepend.current = undefined;
    });
  }

  const divider = replyDivider(replyCount ?? messages.length, optimistic);

  return (
    <div className="conversation-timeline">
      {(showJump || history?.newer) && <button type="button" className="timeline-jump" ref={jumpButton}
        disabled={history?.busy}
        onMouseDown={(event) => {
          // A pointer press should keep the composer's selection and software keyboard.
          if (event.button === 0 && document.activeElement?.matches(".composer textarea")) event.preventDefault();
        }}
        onClick={jumpToLatest}>
        <ChatIcon name="chevronDown" /> Jump to latest
      </button>}
      <div className="timeline" ref={list} role="log" tabIndex={-1} aria-label={scope === "channel" ? "Channel messages" : "Thread replies"}
        aria-busy={history?.busy}>
        <div className="timeline-content">
          {threadParent && <>
            <div className="thread-parent">{threadParent}</div>
            {divider && <div className="thread-reply-divider">{divider}</div>}
          </>}
          {history?.earlier && <div className="timeline-history">
            <button type="button" className="text-button" disabled={history.busy}
              onClick={(event) => loadHistory("before", event.currentTarget)}>Load earlier {scope === "thread" ? "replies" : "messages"}</button>
          </div>}
          {history?.error && <p className="timeline-history form-error" role="alert">Could not load more history. Try again.</p>}
          {rows.length === 0 && pending.length === 0 && !history?.earlier && !history?.newer && (
            typeof emptyLabel === "string" ? <p className="empty">{emptyLabel}</p> : emptyLabel
          )}
          {rows.map((message, index) => {
            const entry = index >= messages.length ? optimistic[index - messages.length] : undefined;
            const date = new Date(message.createdAt);
            const previous = rows[index - 1];
            const day = date.toDateString();
            const newDay = scope === "channel" && day !== (previous && new Date(previous.createdAt).toDateString());
            const relativeDay = newDay ? relativeCalendarDay(day, calendarDays) : undefined;
            const dayLabel = newDay ? relativeDay === undefined ? formatDate.format(date) : relativeDate(relativeDay) : undefined;
            const unread = message.id === firstUnread;
            const threadOpen = message.id === activeThreadId;
            const continuation = !unread && !threadOpen && previous?.id !== activeThreadId && continuesMessageGroup(previous, message, Boolean(entry));
            return (
              <Fragment key={messageRowKey(message)}>
                {dayLabel && !unread && <div className="day-divider">{dayLabel}</div>}
                {unread && (
                  <div className="unread-line">
                    <span>Unread</span>{dayLabel && <span className="unread-date">{dayLabel}</span>}
                    <button type="button" className="text-button" aria-label={`Mark ${scope} as read`} disabled={markingRead}
                      onClick={() => { if (lastSequence !== undefined) onRead(lastSequence); }}>Mark read</button>
                  </div>
                )}
                {entry ? <Message message={message} ownId={ownId} publicOrigin={publicOrigin} continuation={continuation}
                  onOpenProfile={onOpenProfile} onSessionExpired={onSessionExpired} onOpenChannel={onOpenChannel}
                  controls={() => <span className="message-controls send-placeholder">
                    {/* Match the final toolbar, including touch sizes and the hidden reaction picker. */}
                    <span className="message-action reaction-picker-trigger" aria-hidden="true" />
                    {scope === "channel" && <span className="message-action" aria-hidden="true" />}
                    <span className="message-action">
                      {!entry.error && !entry.confirmedId && <span className="send-progress" role="status">
                        <ChatIcon name="clock" /><span className="sr-only">Sending…</span>
                      </span>}
                    </span>
                  </span>}>
                  {entry.error && <div className="queued-message-status">
                    <p className="form-error" role="alert">{entry.error}</p>
                    {onRetrySend && <button type="button" className="text-button" onClick={() => onRetrySend(entry)}>Retry send</button>}
                    {onDiscardSend && <button type="button" className="text-button" onClick={() => onDiscardSend(entry)}>Discard</button>}
                  </div>}
                </Message> : <Message message={message} ownId={ownId} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId} anchor={messageAnchor(scope, message.id)}
                  controls={(onEdit) => renderControls?.(message, onEdit)} onSaveEdit={onSaveEdit}
                  onRemoveLinkPreview={onRemoveLinkPreview} onOpenChannel={onOpenChannel}
                  onOpenProfile={onOpenProfile} onSessionExpired={onSessionExpired} continuation={continuation} threadOpen={threadOpen}>
                  {renderActions?.(message)}
                </Message>}
              </Fragment>
            );
          })}
          {pending.map((entry) => (
            <QueuedMessage key={entry.idempotencyKey} entry={entry} offline={sharedOffline}
              orphanedReply={scope === "channel" && entry.threadId !== null} onRetry={onRetryDelivery} />
          ))}
          {history?.newer && <div className="timeline-history">
            <button type="button" className="text-button" disabled={history.busy}
              onClick={(event) => loadHistory("after", event.currentTarget)}>Load newer {scope === "thread" ? "replies" : "messages"}</button>
          </div>}
        </div>
      </div>
    </div>
  );
}
