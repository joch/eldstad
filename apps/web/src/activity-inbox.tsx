import { useLayoutEffect, useRef } from "react";
import type { ChatAuthor, HandoffActivityEntry, MentionActivityEntry, PersonalAgentTaskActivity, ThreadActivityEntry } from "@eldstad/protocol";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { HANDOFF_LABELS } from "./handoff-card";
import { useTimeFormatters } from "./time-format";
import "./activity-inbox.css";

export type ActivityDestination = { kind: "messages" | "threads" | "handoffs"; id: string; channelId: string }
  | { kind: "personal-agent"; runId: string };

export type ActivityReturn = { key: string; scrollTop: number };

type ActivityInboxProps = {
  threads: ThreadActivityEntry[] | undefined;
  mentions: MentionActivityEntry[] | undefined;
  handoffs: HandoffActivityEntry[] | undefined;
  scheduledTasks: PersonalAgentTaskActivity[] | undefined;
  agentName: string;
  failed: boolean;
  onRetry: () => void;
  onOpen: (destination: ActivityDestination, key: string, scrollTop: number) => void;
  ownId: string;
  restore?: ActivityReturn;
};

type Entry = {
  key: string;
  destination: ActivityDestination;
  author?: ChatAuthor;
  headline: string;
  preview?: string;
  status?: string;
  createdAt: string;
  unread: boolean;
};

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const olderDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function conversationLabel(channelName: string, direct: boolean | undefined, author: ChatAuthor) {
  if (!direct) return `#${channelName}`;
  return channelName === author.name ? "a DM" : channelName;
}

function activityTime(value: string, now: Date, yesterday: Date, time: Intl.DateTimeFormat) {
  const date = new Date(value);
  if (date.toDateString() === now.toDateString()) return time.format(date);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return (date.getFullYear() === now.getFullYear() ? dateFormat : olderDateFormat).format(date);
}

export function ActivityInbox({ threads, mentions, handoffs, scheduledTasks, agentName, failed, onRetry, onOpen, ownId, restore }: ActivityInboxProps) {
  const { time } = useTimeFormatters();
  const list = useRef<HTMLDivElement>(null);
  const restored = useRef<ActivityReturn | undefined>(undefined);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);

  useLayoutEffect(() => {
    if (!restore || restore === restored.current || !list.current || !threads) return;
    const row = [...list.current.querySelectorAll<HTMLButtonElement>("[data-activity-key]")]
      .find((button) => button.dataset.activityKey === restore.key);
    restored.current = restore;
    list.current.scrollTop = restore.scrollTop;
    (row ?? list.current.closest(".activity")?.querySelector<HTMLElement>("h1"))?.focus({ preventScroll: true });
  }, [threads, mentions, handoffs, scheduledTasks, restore]);

  const entries: Entry[] = [
    ...(threads ?? []).map((thread): Entry => {
      const { threadId, channelId, channelName, direct, latestReply, unreadCount } = thread;
      const { author, body, createdAt } = latestReply;
      const id = thread.firstUnreadReplyId ?? thread.latestReplyId;
      const channel = conversationLabel(channelName, direct, author);
      return {
        key: `thread:${threadId}`, destination: id ? { kind: "messages", id, channelId } : { kind: "threads", id: threadId, channelId },
        author, createdAt, unread: unreadCount > 0,
        headline: unreadCount ? `${unreadCount} new ${unreadCount === 1 ? "reply" : "replies"} in ${channel}` : `${author.name} replied in ${channel}`,
        preview: unreadCount ? `${author.name}: ${body}` : body,
      };
    }),
    ...(mentions ?? []).map(({ messageId, channelId, channelName, direct, author, body, createdAt, unread }): Entry => ({
      key: `mention:${messageId}`, destination: { kind: "messages", id: messageId, channelId }, author, createdAt, unread,
      headline: `${author.name} mentioned you in ${conversationLabel(channelName, direct, author)}`,
      preview: body,
    })),
    ...(handoffs ?? []).map(({ handoffId, channelId, channelName, author, summary, state, createdAt, unread }): Entry => ({
      key: `handoff:${handoffId}`, destination: { kind: "handoffs", id: handoffId, channelId }, author, createdAt, unread,
      headline: `${author.name} sent a handoff in #${channelName}`,
      preview: summary, status: HANDOFF_LABELS[state],
    })),
    ...(scheduledTasks ?? []).map(({ runId, name, preview, createdAt, unread }): Entry => ({
      key: `scheduled:${runId}`, destination: { kind: "personal-agent", runId }, createdAt, unread,
      headline: `${agentName} finished ${name}`, preview,
    })),
  ];
  entries.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const unread = entries.filter((entry) => entry.unread);
  const earlier = entries.filter((entry) => !entry.unread);

  function renderRows(rows: Entry[]) {
    return <ul className="activity-feed-list" role="list">
      {rows.map(({ key, destination, author, headline, preview, status, createdAt, unread }) => <li key={key}>
        <button className="activity-feed-row" type="button" data-unread={unread} data-activity-key={key}
          onClick={() => onOpen(destination, key, list.current?.scrollTop ?? 0)}>
          {author ? <Avatar name={author.name} avatarId={author.workspaceName ? undefined : author.avatarId}
            own={!author.workspaceName && (author.owner?.id ?? author.id) === ownId} kind={author.kind} />
            : <span className="activity-feed-agent" aria-hidden="true"><ChatIcon name="sparkles" /></span>}
          <span className="activity-feed-copy">
            <span className="activity-feed-heading">
              <span className="activity-feed-title">{headline}</span>
              <span className="activity-feed-meta">
                {unread && <span className="activity-feed-dot" aria-hidden="true" />}
                <time dateTime={createdAt}>{activityTime(createdAt, now, yesterday, time)}</time>
              </span>
            </span>
            {preview && <span className="activity-feed-preview">{preview}</span>}
            {status && <span className="activity-feed-status">{status}</span>}
          </span>
        </button>
      </li>)}
    </ul>;
  }

  return <div className="activity-inbox activity-feed" ref={list}>
    {failed && <div className="activity-error" role="status">Could not refresh Activity.
      <button type="button" className="text-button" onClick={onRetry}>Try again</button>
    </div>}
    {threads ? <>
      <section aria-label="Unread activity">
        <h2 className="activity-feed-section">Unread <span className="activity-feed-total" aria-live="polite">{unread.length || null}</span></h2>
        {unread.length ? renderRows(unread) : <p className="activity-feed-empty"><ChatIcon name="check" /> You’re all caught up.</p>}
      </section>
      <section aria-label="Earlier activity">
        <h2 className="activity-feed-section">Earlier</h2>
        {earlier.length ? renderRows(earlier) : <p className="activity-feed-empty">No earlier activity.</p>}
      </section>
    </> : !failed && <p className="activity-feed-empty" role="status">Loading Activity…</p>}
  </div>;
}
