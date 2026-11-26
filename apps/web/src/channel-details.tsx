import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ChannelPerson, ChatChannel } from "@eldstad/protocol";
import { CopyLinkAction } from "./action-menu";
import { api, ApiError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import "./channel-details.css";

type DetailsTab = "overview" | "people";
type Sharing = { workspace: string; direction: "incoming" | "outgoing" };
type DetailsChannel = Pick<ChatChannel, "id" | "name" | "description" | "visibility" | "archivedAt">;

export function ChannelDetails({ channel, workspace, sharing, url, onClose, onSessionExpired }: {
  channel: DetailsChannel;
  workspace: string;
  sharing?: Sharing;
  url: string;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const overviewTab = useRef<HTMLButtonElement>(null);
  const peopleTab = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<DetailsTab>("overview");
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
    (next === "overview" ? overviewTab : peopleTab).current?.focus({ preventScroll: true });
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
        event.preventDefault();
        selectTab(event.key === "Home" ? "overview" : event.key === "End" ? "people" : tab === "overview" ? "people" : "overview");
      }}>
        <button type="button" role="tab" ref={overviewTab} id={id + "-overview-tab"} aria-selected={tab === "overview"}
          aria-controls={id + "-overview"} tabIndex={tab === "overview" ? 0 : -1} onClick={() => selectTab("overview")}>Overview</button>
        <button type="button" role="tab" ref={peopleTab} id={id + "-people-tab"} aria-selected={tab === "people"}
          aria-controls={id + "-people"} tabIndex={tab === "people" ? 0 : -1} onClick={() => selectTab("people")}>People</button>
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
