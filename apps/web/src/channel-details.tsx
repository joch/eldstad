import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ChannelPerson, ChatChannel, ChatMessage } from "@eldstad/protocol";
import { CopyLinkAction } from "./action-menu";
import { api, ApiError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import "./channel-details.css";

const detailsTabs = ["overview", "people", "pins"] as const;
type DetailsTab = typeof detailsTabs[number];
const detailsTabLabels: Record<DetailsTab, string> = { overview: "Overview", people: "People", pins: "Pins" };
type Sharing = { workspace: string; direction: "incoming" | "outgoing" };
type DetailsChannel = Pick<ChatChannel, "id" | "name" | "description" | "visibility" | "archivedAt">;

function pinnedMessagePreview({ body, handoff, attachments }: ChatMessage) {
  const text = handoff?.summary.trim() || body.trim() || attachments?.map(({ name }) => name).join(", ") || "Pinned message";
  const characters = Array.from(text.replace(/\s+/gu, " "));
  return characters.length > 180 ? characters.slice(0, 179).join("").trimEnd() + "…" : characters.join("");
}

export function ChannelDetails({ channel, workspace, sharing, url, pins, onOpenPin, onClose, onSessionExpired }: {
  channel: DetailsChannel;
  workspace: string;
  sharing?: Sharing;
  url: string;
  pins?: readonly ChatMessage[];
  onOpenPin?: (messageId: string) => void;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const tabButtons = useRef<Partial<Record<DetailsTab, HTMLButtonElement | null>>>({});
  const [selectedTab, setTab] = useState<DetailsTab>("overview");
  const tabs = pins === undefined ? detailsTabs.slice(0, 2) : detailsTabs;
  const tab = tabs.includes(selectedTab) ? selectedTab : "overview";
  const isPrivate = channel.visibility === "private";
  const channelType = sharing ? "Shared channel" : isPrivate ? "Private channel" : "Workspace channel";
  const workspaceAccess = `Workspace members in ${workspace} can open this channel.`;
  const homeWorkspace = sharing?.direction === "incoming" ? sharing.workspace : workspace;
  const audience = sharing
    ? `New messages are visible to people with access in either ${workspace} or ${sharing.workspace}. Messages from before sharing stay in ${homeWorkspace}.`
    : isPrivate ? "People added to this channel can read it. Guests can read messages posted after they join."
      : workspaceAccess;

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function selectTab(next: DetailsTab) {
    setTab(next);
    tabButtons.current[next]?.focus({ preventScroll: true });
  }

  return <dialog className="channel-details-dialog" ref={dialog} aria-labelledby={id + "-title"}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
    <div className="channel-details-sheet">
      <header className="channel-details-header">
        <span className="channel-details-mark"><ChatIcon name={sharing ? "link" : isPrivate ? "lock" : "conversation"} /></span>
        <div>
          <h2 id={id + "-title"}>#{channel.name}</h2>
          <p>{channelType}{channel.archivedAt && " · Archived"}</p>
        </div>
        <button type="button" className="icon-button" autoFocus aria-label="Close channel details" onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      <div className="channel-details-tabs" role="tablist" aria-label="Channel details" onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        const index = tabs.indexOf(tab);
        const step = event.key === "ArrowLeft" ? -1 : 1;
        event.preventDefault();
        selectTab(event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[tabs.length - 1]
          : tabs[(index + step + tabs.length) % tabs.length]);
      }}>
        {tabs.map((value) => <button type="button" key={value} role="tab" id={id + "-" + value + "-tab"}
          ref={(button) => { tabButtons.current[value] = button; }} aria-selected={tab === value} aria-controls={id + "-" + value}
          tabIndex={tab === value ? 0 : -1} onClick={() => selectTab(value)}>{detailsTabLabels[value]}</button>)}
      </div>
      <section className="channel-details-panel" role="tabpanel" id={id + "-overview"} aria-labelledby={id + "-overview-tab"}
        hidden={tab !== "overview"}>
        <div>
          <h3>Description</h3>
          <p className="channel-details-description">{channel.description || "No description yet."}</p>
        </div>
        <div className="channel-details-audience">
          <ChatIcon name="people" />
          <div><h3>Who can see this?</h3><p>{audience}</p></div>
        </div>
        <div className="channel-details-copy"><CopyLinkAction target="channel" url={url} /></div>
      </section>
      <section className="channel-details-panel channel-details-people" role="tabpanel" id={id + "-people"}
        aria-labelledby={id + "-people-tab"} hidden={tab !== "people"}>
        {tab === "people" && <>
          {sharing ? <h3>{workspace}</h3> : !isPrivate && <p>{workspaceAccess}</p>}
          <ChannelPeopleList channelId={channel.id} shared={sharing?.direction === "incoming"} onSessionExpired={onSessionExpired} />
          {sharing && <div className="channel-details-peer">
            <span className="channel-details-mark"><ChatIcon name="link" /></span>
            <div><h3>{sharing.workspace}</h3><p>Channel access in {sharing.workspace} is managed there.</p></div>
          </div>}
        </>}
      </section>
      {pins !== undefined && <section className="channel-details-panel" role="tabpanel" id={id + "-pins"}
        aria-labelledby={id + "-pins-tab"} hidden={tab !== "pins"}>
        {!pins.length ? <p>{channel.archivedAt ? "No pinned messages yet." : "Pin a message from its actions menu to find it here."}</p>
          : <ul className="channel-details-pins" aria-label="Pinned messages">
            {pins.map((message) => <li key={message.id}>
              <button type="button" disabled={!onOpenPin} onClick={() => onOpenPin?.(message.id)}>
                <Avatar name={message.author.name} avatarId={message.author.avatarId} kind={message.author.kind} />
                <span className="channel-details-pin-copy">
                  <span className="channel-details-pin-meta">
                    <strong>{message.author.name}</strong>{message.threadId && <small>Thread reply</small>}
                  </span>
                  <span className="channel-details-pin-preview">{pinnedMessagePreview(message)}</span>
                </span>
                <ChatIcon name="chevronRight" />
              </button>
            </li>)}
          </ul>}
      </section>}
    </div>
  </dialog>;
}

function ChannelPeopleList({ channelId, shared, onSessionExpired }: {
  channelId: string;
  shared: boolean;
  onSessionExpired: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ people: ChannelPerson[] } | { unavailable: boolean }>();
  useEffect(() => {
    const request = new AbortController();
    void api.channelPeople(channelId, shared, request.signal).then(({ people }) => {
      if (!request.signal.aborted) setResult({ people });
    }).catch((error: unknown) => {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setResult({ unavailable: error instanceof ApiError && [403, 404].includes(error.status) });
    });
    return () => request.abort();
  }, [attempt, channelId, onSessionExpired, shared]);

  if (!result) return <p role="status">Loading people…</p>;
  if ("unavailable" in result) return <div className="channel-details-people-error">
    <p role="alert">{result.unavailable ? "Channel people are unavailable." : "Could not load channel people."}</p>
    {!result.unavailable && <button type="button" className="text-button" onClick={() => {
      setResult(undefined);
      setAttempt((previous) => previous + 1);
    }}>Try again</button>}
  </div>;
  if (!result.people.length) return <p>No people listed.</p>;
  return <ul className="channel-details-roster" aria-label="People with access here">
    {result.people.map(({ id, name, avatarId, role }) => <li key={id}>
      <Avatar name={name} avatarId={avatarId} />
      <span>{name}</span>
      {role !== "member" && <small className={role === "guest" ? "channel-details-guest" : undefined}>
        {role === "owner" ? "Channel owner" : "Guest"}
      </small>}
    </li>)}
  </ul>;
}
