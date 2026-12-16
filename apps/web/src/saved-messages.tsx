import { useLayoutEffect, useRef } from "react";
import type { SavedMessage } from "@eldstad/protocol";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { GuestAuthorLabels } from "./guest-chat";
import "./saved-messages.css";

type SavedMessagesProps = {
  messages: SavedMessage[];
  status: "loading" | "ready" | "error";
  onRetry: () => void;
  onOpen: (entry: SavedMessage) => void;
  onRemove: (entry: SavedMessage) => void;
  removing: ReadonlySet<string>;
  removeError?: string;
  ownId?: string;
};

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const olderDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

export function SavedMessages({ messages, status, onRetry, onOpen, onRemove, removing, removeError, ownId }: SavedMessagesProps) {
  const list = useRef<HTMLUListElement>(null);
  const empty = useRef<HTMLDivElement>(null);
  const removalFocus = useRef<{ button: HTMLButtonElement; messageId: string; index: number }>(null);
  const thisYear = new Date().getFullYear();

  useLayoutEffect(() => {
    const previous = removalFocus.current;
    if (!previous || messages.some(({ messageId }) => messageId === previous.messageId)) return;
    removalFocus.current = null;
    if (document.activeElement !== document.body && document.activeElement !== previous.button) return;
    const rows = list.current?.querySelectorAll<HTMLAnchorElement>(".saved-message-open");
    const next = rows && rows[Math.min(previous.index, rows.length - 1)];
    (next ?? empty.current)?.focus({ preventScroll: true });
  }, [messages]);

  return <div className="saved-messages">
    {status === "error" && <div className="saved-messages-error" role="status">
      <span>Could not load saved messages.</span>
      <button className="text-button" type="button" onClick={onRetry}>Try again</button>
    </div>}
    {removeError && <p className="saved-messages-error" role="alert">{removeError}</p>}
    {messages.length > 0 ? <ul className="saved-messages-list" aria-label="Saved messages" role="list" ref={list}>
      {messages.map((entry, index) => {
        const { messageId, channelName, direct, author, threadId, preview, savedAt } = entry;
        const date = new Date(savedAt);
        const formattedDate = (date.getFullYear() === thisYear ? dateFormat : olderDateFormat).format(date);
        const conversation = direct ? channelName : `#${channelName}`;
        return <li className="saved-message" key={messageId}>
          <a className="saved-message-open" href={`/messages/${encodeURIComponent(messageId)}`} onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
            event.preventDefault();
            onOpen(entry);
          }}>
            <Avatar name={author.name} avatarId={author.workspaceName ? undefined : author.avatarId}
              own={!author.workspaceName && (author.owner?.id ?? author.id) === ownId} kind={author.kind} />
            <span className="saved-message-copy">
              <span className="saved-message-heading">
                <span className="saved-message-byline">
                  <strong title={author.name}>{author.name}</strong>
                  <GuestAuthorLabels author={author} />
                  <span title={conversation}>{direct && channelName === author.name ? "DM" : conversation}</span>
                  {threadId && <small>Thread reply</small>}
                </span>
                <time dateTime={savedAt}><span className="sr-only">Saved </span>{formattedDate}</time>
              </span>
              <span className="saved-message-preview">{preview || "Attachment"}</span>
            </span>
          </a>
          <button className="saved-message-remove" type="button" aria-label="Remove from Saved" title="Remove from Saved"
            aria-disabled={removing.has(messageId)} onClick={(event) => {
              if (removing.has(messageId)) return;
              removalFocus.current = { messageId, index, button: event.currentTarget };
              onRemove(entry);
            }}><ChatIcon name="bookmark" /></button>
        </li>;
      })}
    </ul> : status === "ready" ? <div className="saved-messages-empty" ref={empty} tabIndex={-1}>
      <span className="saved-messages-empty-icon" aria-hidden="true"><ChatIcon name="bookmark" /></span>
      <h2>No saved messages yet</h2>
      <p>Choose <strong>Save for later</strong> from a message menu to find it here.</p>
    </div> : status === "loading" && <p className="saved-messages-loading" role="status">Loading saved messages…</p>}
  </div>;
}
