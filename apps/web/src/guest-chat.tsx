import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FormEvent, MouseEvent } from "react";
import type { ChatAuthor, ChatMessage, ChatUser } from "@eldstad/protocol";
import { api, ApiError, messageForError, post, request, requestResponse } from "./api";
import { MessageAttachments } from "./attachments";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { useChatViewport } from "./chat-viewport";
import { MemberProfileCard } from "./member-profile-card";
import { MessageText } from "./message-text";
import { ReplyContext } from "./reply-context";
import { SlackMessage } from "./slack-message";
import { useTimeFormatters } from "./time-format";
import "./guest-chat.css";

interface GuestSnapshot {
  channel: { id: string; name: string; description: string; canPost: boolean; archived?: boolean };
  messages: ChatMessage[];
  readThrough: number;
  activity?: ChatMessage[];
}

type GuestRoute = { kind: "channel" | "thread" | "message"; id: string }
  | { kind: "activity" | "unavailable" };
type GuestDraft = { body: string; idempotencyKey?: string };

const pollInterval = 5_000;
const anchorOf = (messageId: string) => "guest-message-" + messageId;
const channelPath = (id: string) => "/channels/" + encodeURIComponent(id);
const threadPath = (id: string) => "/threads/" + encodeURIComponent(id);
const messagePath = (id: string) => "/messages/" + encodeURIComponent(id);
const guestFileUrl = (id: string, preview?: boolean) => `/api/guest/files/${encodeURIComponent(id)}${preview ? "/preview" : ""}`;

function currentGuestRoute(): GuestRoute | null {
  const path = window.location.pathname;
  if (path === "/") return null;
  if (/^\/activity\/?$/.test(path)) return { kind: "activity" };
  const match = /^\/(channels|threads|messages)\/([a-f0-9-]+)\/?$/i.exec(path);
  if (!match) return { kind: "unavailable" };
  const kind = match[1] === "channels" ? "channel" : match[1] === "threads" ? "thread" : "message";
  return { kind, id: match[2].toLowerCase() };
}

const accessEnded = (error: unknown) => error instanceof ApiError && [401, 403, 404].includes(error.status);

export function GuestAuthorLabels({ author }: { author: ChatAuthor }) {
  return <>
    {author.guest && <span className="guest-author-label">Guest</span>}
    {author.workspaceName && <span className="guest-author-label guest-author-external">External · {author.workspaceName}</span>}
  </>;
}

function GuestMessage({ message, replyCount, onOpenLink, onOpenProfile, time }: {
  message: ChatMessage; replyCount?: number; onOpenLink: (event: MouseEvent<HTMLAnchorElement>) => void;
  onOpenProfile: (person: ChatAuthor, opener: HTMLElement) => void;
  time: Intl.DateTimeFormat;
}) {
  const threadLink = replyCount !== undefined && (!message.deleted || replyCount > 0) &&
    <a className="guest-message-thread" href={threadPath(message.id)} onClick={onOpenLink}>
      {replyCount ? `${replyCount} ${replyCount === 1 ? "reply" : "replies"}` : "Reply in thread"} <span aria-hidden="true">›</span>
    </a>;
  if (message.deleted) return <article className="guest-message guest-message-deleted" id={anchorOf(message.id)} tabIndex={-1}>
    <div>Message deleted</div>
    {threadLink}
  </article>;
  const author = message.author.kind === "agent" ? message.author : { ...message.author, avatarId: undefined };
  const integration = author.kind === "integration";
  const avatar = <Avatar name={author.name} kind={author.kind} avatarId={author.avatarId} />;
  const sentAt = time.format(new Date(message.createdAt));

  return <article className="guest-message" id={anchorOf(message.id)} tabIndex={-1}>
    {integration ? avatar : <button type="button" className="profile-avatar-trigger" aria-haspopup="dialog"
      aria-label={`View profile for ${author.name}`} onClick={({ currentTarget }) => onOpenProfile(author, currentTarget)}>{avatar}</button>}
    <div className="guest-message-content">
      <div className="message-byline">
        {integration ? <strong>{author.name}</strong> : <button type="button" className="profile-name-trigger" aria-haspopup="dialog"
          onClick={({ currentTarget }) => onOpenProfile(author, currentTarget)}><strong>{author.name}</strong></button>}
        <GuestAuthorLabels author={message.author} />
        {message.author.kind === "integration" && <span className="integration-label">Webhook</span>}
        {message.author.kind === "agent" && <span className="integration-label agent-label">Agent</span>}
        {message.steeredAgent && <span className="integration-label agent-label">Steered agent</span>}
        <a className="guest-message-date" href={messagePath(message.id)} onClick={onOpenLink}
          aria-label={`Open message from ${message.author.name} at ${sentAt}`}>
          <time dateTime={message.createdAt}>{sentAt}</time>
        </a>
      </div>
      {message.slack ? <SlackMessage content={message.slack} fallback={message.body} />
        : <MessageText body={message.body} markdown={message.author.kind === "agent"} formatting={message.author.kind !== "integration"} />}
      {message.attachments && <MessageAttachments attachments={message.attachments} getUrl={guestFileUrl} />}
      {threadLink}
    </div>
  </article>;
}

function GuestComposer({ name, replyTo, draft, onDraftChange, onSent, onAccessCheck }: {
  name: string;
  replyTo?: ChatMessage;
  draft: GuestDraft;
  onDraftChange: (next: GuestDraft) => void;
  onSent: (message: ChatMessage) => void;
  onAccessCheck: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const pendingSend = useRef<AbortController>(null);
  const replyContextId = useId();
  const threadId = replyTo?.id ?? null;
  useEffect(() => () => pendingSend.current?.abort(), []);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = draft.body.trim();
    if (!body || pendingSend.current) return;
    const controller = new AbortController();
    pendingSend.current = controller;
    setPending(true);
    setError("");
    const idempotencyKey = draft.idempotencyKey ?? crypto.randomUUID();
    onDraftChange({ body: draft.body, idempotencyKey });
    try {
      const message = await post<ChatMessage>("/api/guest/messages", { idempotencyKey, threadId, body }, controller.signal);
      if (controller.signal.aborted) return;
      onDraftChange({ body: "" });
      onSent(message);
    } catch (error) {
      if (controller.signal.aborted) return;
      setError(messageForError(error, "Could not send your message. Try again."));
      if (accessEnded(error)) onAccessCheck();
    } finally {
      if (!controller.signal.aborted) {
        pendingSend.current = null;
        setPending(false);
      }
    }
  }

  const label = threadId ? "Reply to thread" : `Message #${name}`;
  return <form className="guest-composer" aria-label={label} onSubmit={send}>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="guest-composer-row">
      {replyTo && <ReplyContext id={replyContextId} message={replyTo} anchor={anchorOf(replyTo.id)} />}
      <textarea aria-label={label} aria-describedby={replyTo ? replyContextId : undefined}
        placeholder={label} value={draft.body} readOnly={pending} maxLength={8000} rows={2}
        onChange={(event) => { onDraftChange({ body: event.currentTarget.value }); setError(""); }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <button type="submit" className="send" disabled={!draft.body.trim() || pending} aria-label={pending ? "Sending…" : "Send"}>
        {pending ? <span aria-hidden="true">…</span> : <ChatIcon name="arrowUp" />}
      </button>
    </div>
  </form>;
}

function GuestMessageLinks({ label, messages, onOpenLink }: {
  label: string; messages: ChatMessage[]; onOpenLink: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return <ol className="guest-links" aria-label={label}>
    {messages.map((message) => <li key={message.id}>
      <a href={messagePath(message.id)} onClick={onOpenLink}>
        <span className="guest-result-name">{message.author.name} <GuestAuthorLabels author={message.author} /></span>
        <span className="guest-muted">{message.body || message.attachments?.[0]?.name || "Open message"}</span>
      </a>
    </li>)}
  </ol>;
}

function GuestSearch({ onOpenLink, onAccessCheck }: {
  onOpenLink: (event: MouseEvent<HTMLAnchorElement>) => void;
  onAccessCheck: () => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ChatMessage[]>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const pendingSearch = useRef<AbortController>(null);
  useEffect(() => () => pendingSearch.current?.abort(), []);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = query.trim();
    if (q.length < 2 || pendingSearch.current) return;
    const controller = new AbortController();
    pendingSearch.current = controller;
    setPending(true);
    setError("");
    try {
      const { messages } = await request<{ messages: ChatMessage[] }>(`/api/guest/search?${new URLSearchParams({ q })}`,
        { signal: controller.signal });
      if (!controller.signal.aborted) setResults(messages);
    } catch (error) {
      if (controller.signal.aborted) return;
      setError(messageForError(error, "Could not search this channel. Try again."));
      if (accessEnded(error)) onAccessCheck();
    } finally {
      if (!controller.signal.aborted) {
        pendingSearch.current = null;
        setPending(false);
      }
    }
  }

  return <div className="guest-search">
    <form className="guest-search-form" role="search" onSubmit={search}>
      <input type="search" aria-label="Search this channel" placeholder="Search this channel" autoFocus value={query} readOnly={pending}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setResults(undefined);
          setError("");
        }} maxLength={200} />
      <button type="submit" className="primary" disabled={query.trim().length < 2 || pending}>{pending ? "Searching…" : "Search"}</button>
    </form>
    {error && <p className="form-error" role="alert">{error}</p>}
    {results && !results.length && <p className="guest-muted" role="status">No matching messages.</p>}
    {results?.length ? <GuestMessageLinks label="Search results" messages={results} onOpenLink={onOpenLink} /> : null}
  </div>;
}

function GuestConversation({ snapshot, user, refresh, onSent }: {
  snapshot: GuestSnapshot; user: ChatUser; refresh: () => void; onSent: (message: ChatMessage) => void;
}) {
  const { time } = useTimeFormatters();
  const { channel, messages } = snapshot;
  const [route, setRoute] = useState(currentGuestRoute);
  const [searchOpen, setSearchOpen] = useState(false);
  const [profile, setProfile] = useState<{ person: ChatAuthor; opener: HTMLElement; visit: GuestRoute | null }>();
  const [drafts, setDrafts] = useState<Record<string, GuestDraft>>({});
  const [markedThrough, setMarkedThrough] = useState(0);
  const [readError, setReadError] = useState("");
  const [markingRead, setMarkingRead] = useState(false);
  const readRequest = useRef<AbortController>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const readThrough = Math.max(snapshot.readThrough, markedThrough);
  const activity = (snapshot.activity ?? messages)
    .filter(({ author, sequence, deleted }) => author.id !== user.id && sequence > readThrough && !deleted);
  const byThread = useMemo(() => {
    const threads = new Map<string | null, ChatMessage[]>();
    for (const message of messages) {
      const topic = threads.get(message.threadId);
      if (topic) topic.push(message);
      else threads.set(message.threadId, [message]);
    }
    return threads;
  }, [messages]);
  const roots = byThread.get(null) ?? [];
  const target = route?.kind === "message" ? messages.find(({ id }) => id === route.id) : undefined;
  const threadId = route?.kind === "thread" ? route.id : target?.threadId;
  const root = threadId ? roots.find(({ id }) => id === threadId) : undefined;
  const thread = root ? byThread.get(root.id) ?? [] : [];
  const unavailable = route?.kind === "unavailable" || (route?.kind === "channel" && route.id !== channel.id)
    || (route?.kind === "message" && !target) || (threadId && !root);
  const latest = Math.max(readThrough, messages.at(-1)?.sequence ?? 0);
  const focusedMessage = target?.id;
  const firstUnreadRoot = roots.find(({ sequence, author, deleted }) => sequence > readThrough && author.id !== user.id && !deleted)?.id;
  const draftScope = root?.id ?? channel.id;

  function openProfile(person: ChatAuthor, opener: HTMLElement) {
    setProfile({ person, opener, visit: route });
  }

  useEffect(() => {
    function onHistory() {
      setRoute(currentGuestRoute());
      setSearchOpen(false);
    }
    window.addEventListener("popstate", onHistory);
    return () => {
      window.removeEventListener("popstate", onHistory);
      readRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!focusedMessage || searchOpen || unavailable) return;
    const message = document.getElementById(anchorOf(focusedMessage));
    message?.scrollIntoView({ block: "nearest" });
    message?.focus({ preventScroll: true });
  }, [focusedMessage, searchOpen, unavailable]);

  function openLink(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    const path = event.currentTarget.pathname;
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
    setRoute(currentGuestRoute());
    setSearchOpen(false);
    if (timeline.current) timeline.current.scrollTop = 0;
  }

  async function markRead() {
    if (readRequest.current || latest <= readThrough) return;
    const controller = new AbortController();
    readRequest.current = controller;
    setMarkingRead(true);
    setReadError("");
    try {
      await requestResponse("/api/guest/read", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ through: latest }), signal: controller.signal });
      if (!controller.signal.aborted) setMarkedThrough(latest);
    } catch (error) {
      if (!controller.signal.aborted) {
        setReadError(messageForError(error, "Could not mark this channel read."));
        if (accessEnded(error)) refresh();
      }
    } finally {
      if (!controller.signal.aborted) {
        readRequest.current = null;
        setMarkingRead(false);
      }
    }
  }

  function messageSent(message: ChatMessage) {
    onSent(message);
    requestAnimationFrame(() => document.getElementById(anchorOf(message.id))?.scrollIntoView({ block: "nearest" }));
  }

  return <>
    <header className="guest-channel-header">
      <div className="guest-channel-title">
        <h1><a href={channelPath(channel.id)} onClick={openLink}><ChatIcon name="lock" /> <span>{channel.name}</span></a></h1>
        {channel.description && <p className="guest-muted">{channel.description}</p>}
        {channel.archived && <p className="guest-muted">Archived channel</p>}
      </div>
      <nav className="guest-channel-actions" aria-label="Channel actions">
        <button type="button" className="secondary" aria-expanded={searchOpen} onClick={() => setSearchOpen(!searchOpen)}>
          {searchOpen ? "Close search" : "Search"}
        </button>
        <a className="secondary" href="/activity" onClick={openLink} aria-current={route?.kind === "activity" && !searchOpen ? "page" : undefined}>
          Activity{activity.length > 0 && <span className="guest-unread-count">{activity.length}<span className="sr-only"> new</span></span>}
        </a>
      </nav>
    </header>
    <div className="guest-timeline" ref={timeline}>
      {searchOpen ? <GuestSearch onOpenLink={openLink} onAccessCheck={refresh} />
        : unavailable ? <div className="guest-empty">
          <h2>Conversation unavailable</h2>
          <a href={channelPath(channel.id)} onClick={openLink}>Return to {channel.name}</a>
        </div>
        : route?.kind === "activity" ? <>
          <div className="guest-subheading">
            <h2>Activity</h2>
            <button type="button" className="secondary" onClick={() => void markRead()} disabled={markingRead || !activity.length}>Mark all read</button>
          </div>
          {readError && <p className="form-error" role="alert">{readError}</p>}
          {activity.length ? <GuestMessageLinks label="Unread activity" messages={activity} onOpenLink={openLink} />
            : <p className="guest-muted">You’re caught up.</p>}
        </> : root ? <>
          <div className="guest-subheading">
            <h2>Thread</h2>
            <a href={channelPath(channel.id)} onClick={openLink}>Back to {channel.name}</a>
          </div>
          <GuestMessage message={root} onOpenLink={openLink} onOpenProfile={openProfile} time={time} />
          {thread.map((message) => <GuestMessage key={message.id} message={message} onOpenLink={openLink} onOpenProfile={openProfile} time={time} />)}
        </> : <>
          {activity.length > 0 && <div className="guest-subheading guest-read-heading">
            <span className="guest-muted">Unread messages</span>
            <button type="button" className="secondary" disabled={markingRead} onClick={() => void markRead()}>Mark all read</button>
          </div>}
          {readError && <p className="form-error" role="alert">{readError}</p>}
          {roots.map((message) => <Fragment key={message.id}>
            {message.id === firstUnreadRoot && <div className="guest-unread-divider"><span>New messages</span></div>}
            <GuestMessage message={message} replyCount={byThread.get(message.id)?.length ?? 0}
              onOpenLink={openLink} onOpenProfile={openProfile} time={time} />
          </Fragment>)}
          {!roots.length && <p className="guest-muted">Messages shared after you joined will appear here.</p>}
        </>}
    </div>
    {profile && profile.visit === route && !searchOpen && !unavailable &&
      <MemberProfileCard key={profile.person.id} person={profile.person} opener={profile.opener} allowDetails={false}
        onSessionExpired={refresh} onClose={() => setProfile(undefined)} />}
    {!channel.archived && !searchOpen && !unavailable && route?.kind !== "activity" &&
      (channel.canPost === false && !root ? <p className="guest-composer channel-posting-notice">
        New posts are limited to channel and workspace owners and admins. You can still reply in threads.
      </p> : <GuestComposer key={draftScope} name={channel.name} replyTo={root}
        draft={drafts[draftScope] ?? { body: "" }}
        onDraftChange={(next) => setDrafts((current) => ({ ...current, [draftScope]: next }))}
        onSent={messageSent} onAccessCheck={refresh} />)}
  </>;
}

export function GuestChat({ user, onSignOut }: { user: ChatUser; onSignOut: () => void }) {
  useChatViewport();
  const [snapshot, setSnapshot] = useState<GuestSnapshot>();
  const [revoked, setRevoked] = useState(false);
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const pendingLoad = useRef<AbortController>(null);

  const refresh = useCallback(async (restart = true) => {
    if (pendingLoad.current && !restart) return;
    pendingLoad.current?.abort();
    const controller = new AbortController();
    pendingLoad.current = controller;
    try {
      const next = await request<GuestSnapshot>("/api/guest/chat", { signal: controller.signal });
      if (!controller.signal.aborted) {
        setSnapshot(next);
        setError("");
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (accessEnded(error)) {
        setSnapshot(undefined);
        setError("");
        setRevoked(true);
      } else {
        setError(messageForError(error, "Could not refresh this channel."));
      }
    } finally {
      if (pendingLoad.current === controller) pendingLoad.current = null;
    }
  }, []);

  useEffect(() => {
    if (revoked) return;
    void refresh();
    function refreshWhenVisible() {
      if (document.visibilityState === "visible") void refresh(false);
    }
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    const timer = window.setInterval(refreshWhenVisible, pollInterval);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      pendingLoad.current?.abort();
    };
  }, [refresh, revoked]);

  function messageSent(message: ChatMessage) {
    setSnapshot((current) => current && !current.messages.some(({ id }) => id === message.id)
      ? { ...current, messages: [...current.messages, message] } : current);
    void refresh();
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError("");
    try {
      await api.signOut();
      onSignOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return onSignOut();
      setSignOutError(messageForError(error, "Could not sign out. Try again."));
      setSigningOut(false);
    }
  }

  return <main className="guest-workspace">
    <header className="guest-workspace-header">
      <div className="brand"><span className="brand-mark" aria-hidden="true" />Eldstad</div>
      <div className="guest-account"><span>{user.name}</span><span className="guest-author-label">Guest</span></div>
      <button type="button" className="secondary" disabled={signingOut} onClick={() => void signOut()}>
        {signingOut ? "Signing out…" : "Sign out"}
      </button>
    </header>
    {signOutError && <p className="guest-status form-error" role="alert">{signOutError}</p>}
    {error && <div className="guest-status" role="alert"><p>{error}</p><button type="button" className="secondary" onClick={() => void refresh()}>Retry</button></div>}
    {revoked ? <div className="guest-empty">
      <h1>Guest access ended</h1>
      <p className="guest-muted">Ask the channel owner if you need access again.</p>
    </div> : snapshot
      ? <GuestConversation snapshot={snapshot} user={user} refresh={refresh} onSent={messageSent} />
      : !error && <p className="guest-empty" role="status">Opening your channel…</p>}
  </main>;
}
