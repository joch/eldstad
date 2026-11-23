import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { ChatMessage, ChatSnapshot, ChatUser, SendMessageInput } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { ConversationLinkKind } from "./api";
import { CreateChannel, ManageChannelMembers } from "./channel-management";
import { useChannelDirectory, useChatData } from "./chat-data";
import { HandoffCard } from "./handoff-card";
import { ManageAgents } from "./manage-agents";
import { ManageMembers } from "./manage-members";
import { ManageWebhooks } from "./manage-webhooks";
import { SlackMessage } from "./slack-message";

type Draft = {
  text: string;
  sending?: boolean;
  error?: string;
  attempt?: SendMessageInput;
};

const EMPTY_DRAFT: Draft = { text: "" };
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
type ChatLink = { kind: "channels" | ConversationLinkKind; id: string };
type ChatRoute = { link: ChatLink | null; knownChannelId?: string };
type LinkResolution = { route: ChatRoute; channelId?: string; error?: "unavailable" | "offline" };

function currentLink(): ChatLink | null {
  const match = /^\/(channels|threads|messages|handoffs)\/([^/]+)\/?$/.exec(window.location.pathname);
  if (!match) return null;
  const [, kind, id] = match;
  if (!(kind === "channels" || kind === "threads" || kind === "messages" || kind === "handoffs") || !id) return null;
  return { kind, id: id.toLowerCase() };
}

function messageAnchor(scope: "channel" | "thread", id: string) {
  return `${scope}-message-${id}`;
}

export function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true" />Eldstad</div>;
}

function Avatar({ name, own = false, kind }: { name: string; own?: boolean; kind?: ChatMessage["author"]["kind"] }) {
  const variation = kind === "integration" ? " avatar-integration" : kind === "agent" ? ` avatar-agent${own ? " avatar-own" : ""}` : own ? " avatar-own" : "";
  return <span className={`avatar${variation}`} aria-hidden="true">{kind === "agent" ? "✳" : Array.from(name.trim())[0]?.toUpperCase()}</span>;
}

function Message({ message, ownId, publicOrigin, anchor, children }: {
  message: ChatMessage; ownId: string; publicOrigin: string; anchor?: string; children?: ReactNode;
}) {
  const integration = message.author.kind === "integration";
  const agent = message.author.kind === "agent";
  const owner = message.author.owner;
  const own = agent ? owner?.id === ownId : message.author.id === ownId;
  return (
    <article className="message" id={anchor} tabIndex={anchor ? -1 : undefined}>
      <Avatar name={message.author.name} own={own} kind={message.author.kind} />
      <div className="message-content">
        <div className="message-byline">
          <strong>{message.author.name}</strong>
          {integration && <span className="integration-label">Webhook</span>}
          {agent && <span className="integration-label agent-label">Agent</span>}
          <time dateTime={message.createdAt}>{TIME_FORMAT.format(new Date(message.createdAt))}</time>
        </div>
        {agent && owner && <p className="agent-owner">{owner.name}’s agent</p>}
        {message.handoff ? <HandoffCard handoff={message.handoff} ownId={ownId} publicOrigin={publicOrigin} />
          : message.slack ? <SlackMessage content={message.slack} fallback={message.body} /> : <p className="message-text">{message.body}</p>}
        {children}
      </div>
    </article>
  );
}

function Timeline({
  scope, messages, ownId, publicOrigin, firstUnread, onRead, markingRead, emptyLabel, renderActions,
}: {
  scope: "channel" | "thread";
  messages: ChatMessage[];
  ownId: string;
  publicOrigin: string;
  firstUnread?: string;
  onRead: () => void;
  markingRead: boolean;
  emptyLabel: string;
  renderActions?: (message: ChatMessage) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const lastMessage = messages.at(-1)?.id;
  const priorLastMessage = useRef<string | undefined>(undefined);
  const initialUnread = useRef(firstUnread);
  const stickToEnd = useRef(true);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element || !lastMessage) return;
    if (!priorLastMessage.current && initialUnread.current) {
      const marker = element.querySelector(".unread-line");
      if (marker) {
        element.scrollTop += marker.getBoundingClientRect().top - element.getBoundingClientRect().top - 16;
      }
    } else if (stickToEnd.current) {
      element.scrollTop = element.scrollHeight;
    }
    priorLastMessage.current = lastMessage;
  }, [lastMessage]);

  return (
    <div className="timeline" ref={list} role="log" aria-label={scope === "channel" ? "Channel messages" : "Thread replies"}
      onScroll={({ currentTarget }) => {
        stickToEnd.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop < 64;
      }}>
      {messages.length === 0 && <p className="empty">{emptyLabel}</p>}
      {messages.map((message, index) => {
        const date = new Date(message.createdAt);
        const previous = index > 0 ? new Date(messages[index - 1].createdAt) : undefined;
        const newDay = scope === "channel" && date.toDateString() !== previous?.toDateString();
        return (
          <Fragment key={message.id}>
            {newDay && <div className="day-divider">{date.toDateString() === new Date().toDateString() ? "Today" : DATE_FORMAT.format(date)}</div>}
            {message.id === firstUnread && (
              <div className="unread-line">
                <span>{scope === "channel" ? "New messages" : "New replies"}</span>
                <button type="button" className="text-button" aria-label={`Mark ${scope} as read`} disabled={markingRead} onClick={onRead}>Mark read</button>
              </div>
            )}
            <Message message={message} ownId={ownId} publicOrigin={publicOrigin} anchor={messageAnchor(scope, message.id)}>{renderActions?.(message)}</Message>
          </Fragment>
        );
      })}
    </div>
  );
}

function Composer({ label, placeholder, draft, onChange, onSend, reply = false }: {
  label: string;
  placeholder: string;
  draft: Draft;
  onChange: (text: string) => void;
  onSend: () => void;
  reply?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const sendLabel = reply ? "Send reply" : "Send message";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (draft.text.trim() && !draft.sending) onSend();
  }

  return (
    <form className="composer" ref={form} onSubmit={submit}>
      {draft.error && <p className="composer-error" role="alert">{draft.error}</p>}
      <div className="composer-box">
        <textarea aria-label={label} rows={1} value={draft.text} placeholder={placeholder} maxLength={4000}
          readOnly={Boolean(draft.attempt)} onChange={(event) => onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              form.current?.requestSubmit();
            }
          }} />
        <button className="send" disabled={!draft.text.trim() || draft.sending}
          aria-label={draft.sending ? "Sending…" : draft.attempt ? "Retry send" : sendLabel}>
          {draft.sending ? "…" : draft.attempt ? "Retry" : <span aria-hidden="true">↑</span>}
        </button>
      </div>
    </form>
  );
}

export function Chat({ user, onSignOut }: { user: ChatUser; onSignOut: () => void }) {
  const { directory, failed: directoryFailed, refresh: refreshDirectory } = useChannelDirectory(onSignOut);
  const [route, setRoute] = useState<ChatRoute>(() => ({ link: currentLink() }));
  const [linkResolution, setLinkResolution] = useState<LinkResolution>();
  const [linkAttempt, setLinkAttempt] = useState(0);
  const { link, knownChannelId } = route;
  const resolution = linkResolution?.route === route ? linkResolution : undefined;
  const selectedChannelId = link?.kind === "channels" ? link.id
    : link ? knownChannelId ?? resolution?.channelId : directory?.defaultChannelId;
  const { snapshot, status, refresh } = useChatData(selectedChannelId, onSignOut, refreshDirectory);
  const loadedChannelId = snapshot?.channel.id;
  const [mobileNav, setMobileNav] = useState(false);
  const [webhooksOpen, setWebhooksOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [createChannelOpen, setCreateChannelOpen] = useState(false);
  const [channelMembersOpen, setChannelMembersOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [readInFlight, setReadInFlight] = useState<string[]>([]);
  const [readError, setReadError] = useState("");
  const [signOutError, setSignOutError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const outgoing = useRef(new Set<string>());
  const backButton = useRef<HTMLButtonElement>(null);
  const threadHeading = useRef<HTMLHeadingElement>(null);
  const channelListButton = useRef<HTMLButtonElement>(null);
  const activeChannel = useRef<HTMLButtonElement>(null);
  const webhooksButton = useRef<HTMLButtonElement>(null);
  const agentsButton = useRef<HTMLButtonElement>(null);
  const membersButton = useRef<HTMLButtonElement>(null);
  const createChannelButton = useRef<HTMLButtonElement>(null);
  const channelMembersButton = useRef<HTMLButtonElement>(null);
  const messageLink = link?.kind !== "channels" ? link : null;
  const linkedMessage = messageLink && snapshot?.messages.find((message) => messageLink.kind === "handoffs"
    ? message.handoff?.id === messageLink.id : message.id === messageLink.id);
  const unavailableLink = messageLink && (!linkedMessage || (messageLink.kind === "threads" && linkedMessage.threadId !== null));
  const threadId = unavailableLink ? null : messageLink?.kind === "threads" ? linkedMessage?.id ?? null : linkedMessage?.threadId ?? null;
  const focusId = linkedMessage && (messageLink?.kind === "handoffs" ? `handoff-${messageLink.id}`
    : messageLink?.kind === "messages" ? messageAnchor(threadId ? "thread" : "channel", linkedMessage.id) : null);

  useEffect(() => {
    if (loadedChannelId && directory && !directory.channels.some(({ id }) => id === loadedChannelId)) refresh();
  }, [directory, loadedChannelId, refresh]);

  useEffect(() => {
    const target = route.link;
    if (!target || target.kind === "channels" || route.knownChannelId) return;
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

  useEffect(() => {
    const updateLink = () => {
      setRoute({ link: currentLink() });
      setMobileNav(false);
      setWebhooksOpen(false);
      setAgentsOpen(false);
      setChannelMembersOpen(false);
      setReadError("");
    };
    window.addEventListener("popstate", updateLink);
    return () => window.removeEventListener("popstate", updateLink);
  }, []);

  useEffect(() => {
    if (focusId) {
      const target = document.getElementById(focusId);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (!threadId) return;
    if (window.matchMedia("(max-width: 680px)").matches) backButton.current?.focus({ preventScroll: true });
    else threadHeading.current?.focus({ preventScroll: true });
  }, [focusId, threadId]);

  useEffect(() => {
    if (mobileNav) activeChannel.current?.focus({ preventScroll: true });
  }, [mobileNav]);

  useEffect(() => {
    const phoneLayout = window.matchMedia("(max-width: 680px)");
    const onChange = (event: MediaQueryListEvent) => {
      if (!event.matches) setMobileNav(false);
    };
    phoneLayout.addEventListener("change", onChange);
    return () => phoneLayout.removeEventListener("change", onChange);
  }, []);

  function openLink(next: ChatLink | null, channelId?: string) {
    const path = next ? `/${next.kind}/${encodeURIComponent(next.id)}` : "/";
    if (window.location.pathname === path) return;
    window.history.pushState(null, "", path);
    setRoute({ link: next, knownChannelId: channelId });
    setWebhooksOpen(false);
    setAgentsOpen(false);
    setChannelMembersOpen(false);
    setReadError("");
  }

  function selectChannel(channelId: string) {
    openLink(channelId === directory?.defaultChannelId ? null : { kind: "channels", id: channelId });
    if (mobileNav) closeChannels();
  }

  function closeThread() {
    if (selectedChannelId && status !== "unavailable") selectChannel(selectedChannelId);
    else openLink(null);
    if (threadId) requestAnimationFrame(() => document.getElementById(`thread-trigger-${threadId}`)?.focus({ preventScroll: true }));
  }

  function closeChannels() {
    setMobileNav(false);
    requestAnimationFrame(() => channelListButton.current?.focus({ preventScroll: true }));
  }

  function closeWebhooks() {
    setWebhooksOpen(false);
    requestAnimationFrame(() => webhooksButton.current?.focus({ preventScroll: true }));
  }

  function closeAgents() {
    setAgentsOpen(false);
    requestAnimationFrame(() => agentsButton.current?.focus({ preventScroll: true }));
  }

  function closeMembers() {
    setMembersOpen(false);
    requestAnimationFrame(() => membersButton.current?.focus({ preventScroll: true }));
  }

  function closeCreateChannel() {
    setCreateChannelOpen(false);
    requestAnimationFrame(() => createChannelButton.current?.focus({ preventScroll: true }));
  }

  function closeChannelMembers() {
    setChannelMembersOpen(false);
    requestAnimationFrame(() => channelMembersButton.current?.focus({ preventScroll: true }));
  }

  async function signOut() {
    setSignOutError("");
    setSigningOut(true);
    try {
      await api.signOut();
      onSignOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSignOutError(messageForError(error, "Could not sign out. Try again."));
    } finally {
      setSigningOut(false);
    }
  }

  async function send(scope: string, parent: string | null) {
    if (!selectedChannelId) return;
    const draft = drafts[scope] ?? EMPTY_DRAFT;
    const body = draft.text.trim();
    if (!body || outgoing.current.has(scope)) return;
    const attempt = draft.attempt ?? { idempotencyKey: crypto.randomUUID(), body, threadId: parent };
    outgoing.current.add(scope);
    setDrafts((previous) => ({ ...previous, [scope]: { text: draft.text, attempt, sending: true } }));
    try {
      await api.send(selectedChannelId, attempt);
      setDrafts((previous) => ({ ...previous, [scope]: EMPTY_DRAFT }));
      refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onSignOut();
        return;
      }
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) refresh();
      const unconfirmed = !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
      setDrafts((previous) => ({
        ...previous,
        [scope]: {
          text: draft.text,
          attempt: unconfirmed ? attempt : undefined,
          error: unconfirmed ? "Could not confirm delivery. Retry to send safely." : error.message,
        },
      }));
    } finally {
      outgoing.current.delete(scope);
    }
  }

  async function markRead(scope: string, parent: string | null, through: number | undefined) {
    if (!selectedChannelId || through === undefined || readInFlight.includes(scope)) return;
    setReadError("");
    setReadInFlight((previous) => [...previous, scope]);
    try {
      await api.markRead(selectedChannelId, { threadId: parent, through });
      refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) refresh();
        setReadError(messageForError(error, "Could not mark as read. Try again."));
      }
    } finally {
      setReadInFlight((previous) => previous.filter((entry) => entry !== scope));
    }
  }

  function renderRail(workspace?: ChatSnapshot["workspace"], unreadChannel = false) {
    const channels = directory?.channels ?? [];
    return (
      <aside className="rail" id="channel-list" aria-label="Channel list">
        <div className="rail-header">
          <div className="rail-brand">
            <Brand />
            {workspace && workspace.name !== "Eldstad" && <p className="rail-workspace-name">{workspace.name}</p>}
          </div>
          <button type="button" className="icon-button mobile-only" aria-label="Close channel list" onClick={closeChannels}>×</button>
        </div>
        <nav aria-label="Channels" className="channel-nav">
          <div className="channel-nav-heading">
            <h2>Channels</h2>
            {directory?.canCreateChannel && <button type="button" className="text-button add-channel" aria-label="Create channel"
              aria-haspopup="dialog" ref={createChannelButton} onClick={() => setCreateChannelOpen(true)}>+</button>}
          </div>
          {channels.filter(({ id }) => status !== "unavailable" || id !== selectedChannelId).map((channel) => {
            const selected = channel.id === selectedChannelId;
            return (
              <button type="button" className="channel-entry" key={channel.id} aria-current={selected ? "page" : undefined}
                ref={selected ? activeChannel : undefined} onClick={() => selectChannel(channel.id)}>
                {channel.visibility === "private" ? <span aria-hidden="true" className="private-lock" /> : <span aria-hidden="true" className="hash">#</span>}
                <span>{channel.name}</span>
                {selected && unreadChannel && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>}
              </button>
            );
          })}
        </nav>
        {workspace?.canManageMembers && <nav aria-label="Workspace" className="channel-nav">
          <h2>Workspace</h2>
          <button type="button" className="workspace-action" aria-label="Manage members" aria-haspopup="dialog"
            ref={membersButton} onClick={() => setMembersOpen(true)}>Members</button>
        </nav>}
        <div className="account">
          {signOutError && <p className="form-error" role="alert">{signOutError}</p>}
          <div className="account-name"><Avatar name={user.name} own /><strong>{user.name}</strong></div>
          <button type="button" className="text-button" disabled={signingOut} onClick={() => void signOut()}>{signingOut ? "Signing out…" : "Sign out"}</button>
        </div>
      </aside>
    );
  }

  function renderCreateChannel() {
    if (!createChannelOpen || !directory?.canCreateChannel) return null;
    return <CreateChannel onClose={closeCreateChannel} onSessionExpired={onSignOut} onCreated={(channel) => {
      setCreateChannelOpen(false);
      setMobileNav(false);
      selectChannel(channel.id);
      refreshDirectory();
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

  if (!snapshot) {
    const unavailable = status === "unavailable" || resolution?.error === "unavailable";
    const offline = status === "offline" || resolution?.error === "offline";
    const unavailableMessage = link?.kind === "handoffs" ? "This handoff is unavailable."
      : messageLink ? "This conversation link is unavailable." : "This channel is unavailable.";
    return (
      <div className={`workspace${mobileNav ? " show-channels" : ""}`} onKeyDown={(event) => {
        if (event.key === "Escape" && mobileNav) closeChannels();
      }}>
        {renderRail()}
        <main className="channel">
          <header className="section-header">
            <button className="icon-button mobile-only" type="button" aria-label="Open channel list" aria-controls="channel-list"
              aria-expanded={mobileNav} ref={channelListButton} onClick={() => setMobileNav(true)}><span className="menu-icon" aria-hidden="true" /></button>
            <div className="section-title"><h1>Channel</h1></div>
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
        {renderCreateChannel()}
      </div>
    );
  }

  const { workspace, channel, messages, readPositions } = snapshot;
  const publicOrigin = snapshot.publicOrigin ?? window.location.origin;
  const roots = messages.filter((message) => message.threadId === null);
  const replies = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    if (!message.threadId) continue;
    const thread = replies.get(message.threadId);
    if (thread) thread.push(message);
    else replies.set(message.threadId, [message]);
  }
  const parentMessage = roots.find((message) => message.id === threadId);
  const activeReplies = parentMessage ? replies.get(parentMessage.id) ?? [] : [];
  const firstUnread = (entries: ChatMessage[], scope: string) => entries.find((message) => message.author.id !== user.id && message.sequence > (readPositions[scope] ?? 0));
  const unreadChannel = firstUnread(roots, channel.id);

  function composer(scope: string, parent: string | null, label: string, placeholder: string) {
    return <Composer label={label} placeholder={placeholder} draft={drafts[scope] ?? EMPTY_DRAFT}
      reply={parent !== null} onSend={() => void send(scope, parent)} onChange={(text) => {
        setDrafts((previous) => ({ ...previous, [scope]: { text } }));
      }} />;
  }

  return (
    <div className={`workspace${parentMessage ? " has-thread" : ""}${mobileNav ? " show-channels" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (mobileNav) closeChannels();
        else if (threadId) closeThread();
      }}>
      {renderRail(workspace, Boolean(unreadChannel))}
      <main className={`channel${channel.canManageMembers ? " channel-with-members" : ""}`}>
        <header className="section-header">
          <button className="icon-button mobile-only" type="button" aria-label="Open channel list" aria-controls="channel-list"
            aria-expanded={mobileNav} ref={channelListButton} onClick={() => setMobileNav(true)}><span className="menu-icon" aria-hidden="true" /></button>
          <div className="section-title">
            <h1><span className="hash">#</span> {channel.name}</h1>
            {(channel.visibility === "private" || channel.description) && <p>
              {channel.visibility === "private" && <><span>Private channel</span>{channel.description && " · "}</>}
              {channel.description}
            </p>}
          </div>
          <div className="channel-actions">
            <button type="button" className="secondary agent-manager" aria-label="Manage your agents" aria-haspopup="dialog"
              ref={agentsButton} onClick={() => setAgentsOpen(true)}>Agents</button>
            {channel.canManageWebhooks && <button type="button" className="secondary webhook-manager" aria-label="Manage webhooks"
              aria-haspopup="dialog" ref={webhooksButton} onClick={() => setWebhooksOpen(true)}>Webhooks</button>}
            {channel.canManageMembers && <button type="button" className="secondary channel-members-manager" aria-label="Manage channel members"
              aria-haspopup="dialog" ref={channelMembersButton} onClick={() => setChannelMembersOpen(true)}>Members</button>}
          </div>
        </header>
        {status === "offline" && <div className="connection" role="status"><span>Connection lost. Reconnecting…</span><button type="button" className="text-button" onClick={refresh}>Retry</button></div>}
        {readError && <p className="connection" role="alert">{readError}</p>}
        {unavailableLink && <div className="connection"><p role="alert">{messageLink?.kind === "handoffs" ? "This handoff is unavailable." : "This conversation link is unavailable."}</p>
          <button type="button" className="text-button" onClick={closeThread}>Back to channel</button></div>}
        <Timeline scope="channel" messages={roots} ownId={user.id} publicOrigin={publicOrigin} firstUnread={unreadChannel?.id} emptyLabel="Start the conversation."
          markingRead={readInFlight.includes(channel.id)} onRead={() => void markRead(channel.id, null, roots.at(-1)?.sequence)}
          renderActions={(message) => {
            const entries = replies.get(message.id) ?? [];
            const unread = entries.filter((reply) => reply.author.id !== user.id && reply.sequence > (readPositions[message.id] ?? 0)).length;
            const count = entries.length;
            return (
              <button type="button" id={`thread-trigger-${message.id}`} className="thread-trigger"
                aria-controls={parentMessage?.id === message.id ? "thread-view" : undefined}
                aria-expanded={parentMessage?.id === message.id} onClick={() => openLink({ kind: "threads", id: message.id }, channel.id)}>
                {count ? `${count} ${count === 1 ? "reply" : "replies"}` : "Reply in thread"}
                {unread > 0 && <span className="new-count">{unread} new</span>}
                <span aria-hidden="true">›</span>
              </button>
            );
          }} />
        {composer(channel.id, null, "Message to channel", `Message #${channel.name}`)}
      </main>
      {parentMessage && (
        <section className="thread" id="thread-view" aria-labelledby="thread-title">
          <header className="section-header thread-header">
            <button type="button" className="text-button mobile-only" ref={backButton} onClick={closeThread}>← Back to #{channel.name}</button>
            <h2 id="thread-title" tabIndex={-1} ref={threadHeading}>Thread</h2>
            <button type="button" className="icon-button desktop-only" aria-label="Close thread" onClick={closeThread}>×</button>
          </header>
          {status === "offline" && <div className="connection mobile-only" role="status">Connection lost. Reconnecting…</div>}
          {readError && <p className="connection mobile-only" role="alert">{readError}</p>}
          <div className="thread-parent"><Message message={parentMessage} ownId={user.id} publicOrigin={publicOrigin} /></div>
          <Timeline key={parentMessage.id} scope="thread" messages={activeReplies} ownId={user.id} publicOrigin={publicOrigin} emptyLabel="No replies yet."
            firstUnread={firstUnread(activeReplies, parentMessage.id)?.id} markingRead={readInFlight.includes(parentMessage.id)}
            onRead={() => void markRead(parentMessage.id, parentMessage.id, activeReplies.at(-1)?.sequence)} />
          {composer(parentMessage.id, parentMessage.id, "Reply to thread", "Reply to thread")}
        </section>
      )}
      {agentsOpen && <ManageAgents key={channel.id} channel={channel} onClose={closeAgents} onSessionExpired={onSignOut} />}
      {workspace.canManageMembers && membersOpen && <ManageMembers workspaceName={workspace.name} onClose={closeMembers} onSessionExpired={onSignOut} />}
      {channel.canManageWebhooks && webhooksOpen && <ManageWebhooks key={channel.id} channel={channel} onClose={closeWebhooks} onSessionExpired={onSignOut} />}
      {channel.canManageMembers && channelMembersOpen && <ManageChannelMembers key={channel.id} channel={channel}
        onClose={closeChannelMembers} onSessionExpired={onSignOut} />}
      {renderCreateChannel()}
    </div>
  );
}
