import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ChannelPerson, ChannelPushMode, ChatAuthor, ChatChannel, ChatMessage } from "@eldstad/protocol";
import { CopyLinkAction } from "./action-menu";
import { api, ApiError } from "./api";
import { Avatar } from "./avatar";
import { ChannelTopicText } from "./channel-topic-text";
import { ChatIcon } from "./chat-icons";
import { OptionPicker } from "./search-channel-picker";
import "./channel-details.css";

const detailsTabs = ["overview", "people", "pins"] as const;
type DetailsTab = typeof detailsTabs[number];
const detailsTabLabels: Record<DetailsTab, string> = { overview: "Overview", people: "People", pins: "Pins" };
type Sharing = "incoming" | "outgoing";
type DetailsChannel = Pick<ChatChannel, "id" | "name" | "description" | "visibility" | "archivedAt">;

function pinnedMessagePreview({ body, handoff, attachments }: ChatMessage) {
  const text = handoff?.summary.trim() || body.trim() || attachments?.map(({ name }) => name).join(", ") || "Pinned message";
  const characters = Array.from(text.replace(/\s+/gu, " "));
  return characters.length > 180 ? characters.slice(0, 179).join("").trimEnd() + "…" : characters.join("");
}

export function ChannelDetails({ channel, workspace, sharing, url, pinsCursor, onOpenPin, onOpenProfile, onClose, onSessionExpired }: {
  channel: DetailsChannel;
  workspace: string;
  sharing?: Sharing;
  url: string;
  pinsCursor?: number;
  onOpenPin?: (messageId: string) => void;
  onOpenProfile: (person: ChatAuthor, opener: HTMLElement) => void;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const tabButtons = useRef<Partial<Record<DetailsTab, HTMLButtonElement | null>>>({});
  const [selectedTab, setTab] = useState<DetailsTab>("overview");
  const [pinState, setPinState] = useState<{ channelId: string; messages?: ChatMessage[]; failed?: true }>();
  const [pinAttempt, setPinAttempt] = useState(0);
  const tabs = pinsCursor === undefined ? detailsTabs.slice(0, 2) : detailsTabs;
  const tab = tabs.includes(selectedTab) ? selectedTab : "overview";
  const pins = pinState?.channelId === channel.id ? pinState.messages : undefined;
  const pinsFailed = pinState?.channelId === channel.id && pinState.failed;
  const isPrivate = channel.visibility === "private";
  const channelType = sharing ? "Shared channel" : isPrivate ? "Private channel" : "Workspace channel";
  const workspaceAccess = `Workspace members in ${workspace} can open this channel.`;
  const audience = sharing
    ? "People with access on the host side can read the full channel history. Partner participants can read messages in threads opened since sharing began."
    : isPrivate ? "People added to this channel can read it. Guests can read messages posted after they join."
      : workspaceAccess;

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (tab !== "pins" || pinsCursor === undefined) return;
    const controller = new AbortController();
    void api.chatPins(channel.id, controller.signal).then(({ messages }) => {
      if (!controller.signal.aborted) setPinState({ channelId: channel.id, messages });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setPinState({ channelId: channel.id, failed: true });
    });
    return () => controller.abort();
  }, [channel.id, onSessionExpired, pinAttempt, pinsCursor, tab]);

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
          <ChannelTopicText text={channel.description || "No description yet."} className="channel-details-description" />
        </div>
        <div className="channel-details-audience">
          <ChatIcon name="people" />
          <div><h3>Who can see this?</h3><p>{audience}</p></div>
        </div>
        {sharing !== "incoming" && !channel.archivedAt &&
          <ChannelNotifications key={channel.id} channelId={channel.id} onSessionExpired={onSessionExpired} />}
        <div className="channel-details-copy"><CopyLinkAction target="channel" url={url} /></div>
      </section>
      <section className="channel-details-panel channel-details-people" role="tabpanel" id={id + "-people"}
        aria-labelledby={id + "-people-tab"} hidden={tab !== "people"}>
        {tab === "people" && <>
          {!sharing && !isPrivate && <p>{workspaceAccess}</p>}
          <ChannelPeopleList channelId={channel.id} shared={sharing === "incoming"} workspace={sharing ? workspace : undefined}
            onOpenProfile={onOpenProfile} onSessionExpired={onSessionExpired} />
          {sharing && <p className="input-hint">Each workspace manages access for its own members.</p>}
        </>}
      </section>
      {pinsCursor !== undefined && <section className="channel-details-panel" role="tabpanel" id={id + "-pins"}
        aria-labelledby={id + "-pins-tab"} hidden={tab !== "pins"}>
        {pinsFailed ? <div><p role="alert">Could not load pinned messages.</p>
          <button type="button" className="text-button" onClick={() => setPinAttempt((value) => value + 1)}>Try again</button></div>
          : !pins ? <p role="status">Loading pinned messages…</p>
          : !pins.length ? <p>{channel.archivedAt ? "No pinned messages yet." : "Pin a message from its actions menu to find it here."}</p>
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

const notificationModes = [
  { id: "default", label: "Use my defaults" },
  { id: "all", label: "All messages" },
  { id: "mentions", label: "Mentions only" },
  { id: "muted", label: "Muted" },
] as const satisfies readonly { id: ChannelPushMode; label: string }[];
const notificationHints: Record<ChannelPushMode, string> = {
  default: "Mentions, plus replies in followed threads if you’ve enabled those alerts.",
  all: "Push notifications for new posts and replies, including webhook posts.",
  mentions: "Push notifications when someone mentions you or one of your roles.",
  muted: "Push is off for this channel. Activity and unread badges stay on.",
};

type ChannelNotificationState = { kind: "loading" | "failed" | "unavailable" }
  | { kind: "ready"; mode: ChannelPushMode; status?: "saving" | "saved" | "failed" };

function ChannelNotifications({ channelId, onSessionExpired }: { channelId: string; onSessionExpired: () => void }) {
  const hintId = useId();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ChannelNotificationState>({ kind: "loading" });
  const saveRequest = useRef<AbortController>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    void api.channelPushPreferences(channelId, signal).then(({ mode }) => {
      if (!controller.signal.aborted) setState({ kind: "ready", mode });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setState({ kind: error instanceof ApiError && [403, 404].includes(error.status) ? "unavailable" : "failed" });
    });
    return () => controller.abort();
  }, [attempt, channelId, onSessionExpired]);

  useEffect(() => () => saveRequest.current?.abort(), []);

  async function save(next: ChannelPushMode, trigger: HTMLButtonElement) {
    if (state.kind !== "ready" || saveRequest.current) return;
    const { mode } = state;
    const controller = new AbortController();
    saveRequest.current = controller;
    setState({ kind: "ready", mode: next, status: "saving" });
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
      const saved = await api.updateChannelPushPreferences(channelId, { mode: next }, signal);
      if (!controller.signal.aborted) setState({ kind: "ready", mode: saved.mode, status: "saved" });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else if (error instanceof ApiError && [403, 404].includes(error.status)) setState({ kind: "unavailable" });
      else setState({ kind: "ready", mode, status: "failed" });
    } finally {
      saveRequest.current = undefined;
      if (!controller.signal.aborted) requestAnimationFrame(() => {
        if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
      });
    }
  }

  return <div className="channel-details-notifications">
    <h3>Notifications</h3>
    {state.kind === "loading" && <p role="status">Loading notifications…</p>}
    {state.kind === "unavailable" && <p role="alert">Channel notifications are unavailable.</p>}
    {state.kind === "failed" && <div className="channel-details-retry">
      <p role="alert">Could not load notifications.</p>
      <button type="button" className="text-button" onClick={() => {
        setState({ kind: "loading" });
        setAttempt((previous) => previous + 1);
      }}>Try again</button>
    </div>}
    {state.kind === "ready" && <>
      <OptionPicker label="Notifications" hideLabel stacked value={state.mode} options={notificationModes}
        descriptionId={hintId} disabled={state.status === "saving"} onChange={(mode, trigger) => void save(mode, trigger)} />
      <p id={hintId}>{notificationHints[state.mode]}</p>
      {state.status === "saving" && <p role="status">Saving…</p>}
      {state.status === "saved" && <span className="sr-only" role="status">Notification setting saved.</span>}
      {state.status === "failed" && <p className="form-error" role="alert">Could not save notifications. Try again.</p>}
    </>}
  </div>;
}

function ChannelPeopleList({ channelId, shared, workspace, onOpenProfile, onSessionExpired }: {
  channelId: string;
  shared: boolean;
  workspace?: string;
  onOpenProfile: (person: ChatAuthor, opener: HTMLElement) => void;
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
  if ("unavailable" in result) return <div className="channel-details-retry">
    <p role="alert">{result.unavailable ? "Channel people are unavailable." : "Could not load channel people."}</p>
    {!result.unavailable && <button type="button" className="text-button" onClick={() => {
      setResult(undefined);
      setAttempt((previous) => previous + 1);
    }}>Try again</button>}
  </div>;
  if (!result.people.length) return <p>No people listed.</p>;
  const groups = new Map<string | undefined, ChannelPerson[]>([[undefined, []]]);
  for (const person of result.people) {
    const people = groups.get(person.workspaceName);
    if (people) people.push(person);
    else groups.set(person.workspaceName, [person]);
  }

  return [...groups.entries()].filter(([, people]) => people.length > 0).map(([workspaceName, people]) => {
    const label = workspaceName ?? workspace;
    return <div className="channel-details-person-group" key={workspaceName ?? ""}>
      {label && <h3>{label}{!workspaceName && " (your workspace)"}</h3>}
      <ul className="channel-details-roster" aria-label={label ?? "People with access here"}>
        {people.map(({ id, name, avatarId, role }) => <li key={id}>
          {workspaceName ? <div className="channel-details-person"><Avatar name={name} /><span>{name}</span></div>
            : <button type="button" className="profile-name-trigger channel-details-person" aria-haspopup="dialog"
              onClick={({ currentTarget }) => onOpenProfile({ id, name, avatarId, guest: role === "guest" }, currentTarget)}>
              <Avatar name={name} avatarId={avatarId} /><span>{name}</span>
            </button>}
          {role !== "member" && <small className={role === "guest" ? "channel-details-guest" : undefined}>
            {role === "owner" ? "Channel owner" : "Guest"}
          </small>}
        </li>)}
      </ul>
    </div>;
  });
}
