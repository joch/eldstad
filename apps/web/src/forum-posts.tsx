import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ReactNode } from "react";
import { forumPostTitleMaxLength, reactionEmojis } from "@eldstad/protocol";
import type { ChatMessage, ForumPostPage, ForumTag } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { ChatIcon } from "./chat-icons";
import { EmojiPickerDialog } from "./emoji-picker-dialog";
import { ForumTagLabels } from "./forum-tags";
import { reactionEmojiLabel } from "./message-reaction-picker";
import { OptionPicker } from "./search-channel-picker";
import { useTimeFormatters } from "./time-format";
import { WorkspaceEmojiImage } from "./workspace-emoji-image";
import "./forum-posts.css";

type LoadedPosts = ForumPostPage & { q: string; reaction?: string; tagId?: string; revision?: number; pages: number };

export function ForumPinnedLabel() {
  return <span className="forum-pinned"><ChatIcon name="pin" /> Pinned</span>;
}

export function ForumPosts({ channelId, revision, activePost, archived, canPost, composerOpen, hasDraft, unreadThrough, tags,
  onToggleComposer, onOpen, onRead, onSessionExpired, renderReactions }: {
  channelId: string;
  revision?: number;
  activePost?: string;
  archived: boolean;
  canPost: boolean;
  composerOpen: boolean;
  hasDraft: boolean;
  unreadThrough?: number;
  tags?: ForumTag[];
  onToggleComposer: () => void;
  onOpen: (id: string) => void;
  onRead: (through: number) => void;
  onSessionExpired: () => void;
  renderReactions: (message: ChatMessage) => ReactNode;
}) {
  const { dateTime } = useTimeFormatters();
  const [searchText, setSearchText] = useState("");
  const [q, setQuery] = useState("");
  const [reaction, setReaction] = useState<string>();
  const [selectedTagId, setTagId] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [page, setPage] = useState<LoadedPosts>();
  const [requestedPages, setRequestedPages] = useState(1);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const attemptedRead = useRef<number>(undefined);
  const loadedPage = useEffectEvent(() => page);
  const expireSession = useEffectEvent(onSessionExpired);
  const markRead = useEffectEvent(onRead);
  const tagId = selectedTagId && (!tags || tags.some(({ id }) => id === selectedTagId)) ? selectedTagId : undefined;
  const current = page?.q === q && page.reaction === reaction && page.tagId === tagId ? page : undefined;

  useEffect(() => {
    if (selectedTagId && !tagId) {
      setTagId("");
      setRequestedPages(1);
    }
  }, [selectedTagId, tagId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = searchText.trim();
      if (next === q) return;
      setQuery(next);
      setRequestedPages(1);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [q, searchText]);

  useEffect(() => {
    const previous = loadedPage();
    const append = previous?.q === q && previous.reaction === reaction && previous.tagId === tagId && previous.revision === revision ? previous : undefined;
    setError("");
    if (append && (append.pages >= requestedPages || !append.nextCursor)) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);

    async function load() {
      let before = append?.nextCursor;
      let pages = append?.pages ?? 0;
      const posts = [...(append?.posts ?? [])];
      do {
        const next = await api.forumPosts(channelId, { q, reaction, tagId, before }, controller.signal);
        posts.push(...next.posts);
        before = next.nextCursor;
        pages++;
      } while (before && pages < requestedPages && !controller.signal.aborted);

      if (!controller.signal.aborted) {
        // A post can move toward the top while another page is fetched.
        const uniquePosts = Array.from(new Map(posts.map((post) => [post.message.id, post])).values());
        setPage({ q, reaction, tagId, revision, posts: uniquePosts, nextCursor: before, pages });
      }
    }

    void load().catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) expireSession();
      else if (cause instanceof ApiError && [403, 404].includes(cause.status)) {
        setPage(undefined);
        setError("This forum is unavailable.");
      } else setError("Could not load forum posts.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [channelId, q, reaction, tagId, revision, requestedPages, reload]);

  useEffect(() => {
    if (!current || searchText.trim() || q || reaction || tagId || unreadThrough === undefined) return;
    const through = unreadThrough;
    function acknowledge() {
      if (attemptedRead.current === through || document.hidden || !document.hasFocus() || document.querySelector("dialog:modal")) return;
      attemptedRead.current = through;
      markRead(through);
    }
    document.addEventListener("visibilitychange", acknowledge);
    document.addEventListener("close", acknowledge, true);
    window.addEventListener("focus", acknowledge);
    acknowledge();
    return () => {
      document.removeEventListener("visibilitychange", acknowledge);
      document.removeEventListener("close", acknowledge, true);
      window.removeEventListener("focus", acknowledge);
    };
  }, [Boolean(current), q, reaction, searchText, tagId, unreadThrough]);

  function filter(emoji?: string) {
    if (emoji === reaction) return;
    setReaction(emoji);
    setRequestedPages(1);
  }

  function closePicker() {
    setPickerOpen(false);
    filterButton.current?.focus({ preventScroll: true });
  }

  function clearSearch() {
    setSearchText("");
    setQuery("");
    setRequestedPages(1);
    searchInput.current?.focus();
  }

  const additionalReaction = reaction && !reactionEmojis.some((emoji) => emoji === reaction) ? reaction : undefined;
  const customId = additionalReaction?.startsWith("custom:") ? additionalReaction.slice("custom:".length) : undefined;

  return <section className="forum-posts" aria-label="Forum posts">
    <div className="forum-toolbar">
      <div className="forum-search-row">
        <div className="search-input-row forum-search-input">
          <ChatIcon name="search" />
          <input ref={searchInput} type="search" aria-label="Search post titles" placeholder="Search post titles"
            value={searchText} maxLength={forumPostTitleMaxLength} autoComplete="off" enterKeyHint="search"
            onChange={(event) => setSearchText(event.currentTarget.value)} onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || !searchText) return;
              event.preventDefault();
              event.stopPropagation();
              clearSearch();
            }} />
          {searchText && <button type="button" className="icon-button" aria-label="Clear title search" onClick={clearSearch}><ChatIcon name="close" /></button>}
        </div>
        {!archived && canPost && <button type="button" className={composerOpen ? "secondary" : "primary"}
          aria-expanded={composerOpen} aria-controls={composerOpen ? "forum-new-post" : undefined} onClick={onToggleComposer}>
          {composerOpen ? "Hide composer" : hasDraft ? "Resume draft" : "New post"}
        </button>}
      </div>
      <div className="forum-filter-row">
        <div className="forum-filters" role="group" aria-label="Filter by reaction">
          <button type="button" className="secondary" aria-label="Any reaction" aria-pressed={!reaction} onClick={() => filter()}>
            <span className="forum-reaction-reset-wide">Any reaction</span><span className="forum-reaction-reset-compact">Any</span>
          </button>
          {reactionEmojis.map((emoji) => <button key={emoji} type="button" className="secondary"
            aria-label={reactionEmojiLabel(emoji)} title={reactionEmojiLabel(emoji)} aria-pressed={reaction === emoji}
            onClick={() => filter(reaction === emoji ? undefined : emoji)}>{emoji}</button>)}
          {additionalReaction && <button type="button" className="secondary" aria-pressed="true"
            aria-label={customId ? "Clear workspace emoji filter" : `Clear ${additionalReaction} filter`} onClick={() => filter()}>
            {customId ? <WorkspaceEmojiImage id={customId} /> : additionalReaction}
          </button>}
          <button type="button" className="secondary" ref={filterButton} aria-label="Choose reaction filter" title="Choose reaction filter"
            aria-haspopup="dialog" onClick={() => setPickerOpen(true)}><ChatIcon name="smile" /></button>
        </div>
        {tags && tags.length > 0 && <div className="forum-tag-filter" data-active={Boolean(tagId)}><OptionPicker label="Filter by tag" hideLabel floating value={tagId ?? ""}
          options={[{ id: "", label: "All tags" }, ...tags.map(({ id, name }) => ({ id, label: name }))]}
          onChange={(id) => { setTagId(id); setRequestedPages(1); }} /></div>}
      </div>
    </div>
    <div className="forum-scroll" aria-busy={loading}>
      {current?.posts.length ? <ul className="forum-list">
        {current.posts.map(({ message, title, lastActivityAt, replyCount, unread }) => {
          const active = message.id === activePost;
          return <li key={message.id} className="forum-row" data-active={active || undefined}>
            <button type="button" className="forum-post" id={`thread-trigger-${message.id}`}
              aria-controls={active ? "thread-view" : undefined} aria-expanded={active} onClick={() => onOpen(message.id)}>
              <span className="forum-post-title">{title}{unread && <span className="unread-dot"><span className="sr-only">Unread</span></span>}</span>
              <span className="forum-post-meta">
                {message.pinnedAt && <ForumPinnedLabel />}
                <span>{message.author.name}</span>
                <span>{replyCount} {replyCount === 1 ? "reply" : "replies"}</span>
                <time dateTime={lastActivityAt} title="Latest activity">{dateTime.format(new Date(lastActivityAt))}</time>
                {message.forumClosed && <span className="forum-closed"><ChatIcon name="lock" /> Closed</span>}
              </span>
              <ForumTagLabels tags={message.forumTags} />
            </button>
            {renderReactions(message)}
          </li>;
        })}
      </ul> : !error && (loading || !current) ? <p className="forum-status" role="status">Loading posts…</p> : !error &&
        <p className="forum-status">{q || tagId ? "No posts match these filters." : reaction ? "No posts with this reaction." : "No posts yet."}</p>}
      {error && <div className="forum-status"><p role="alert">{error}</p>
        <button type="button" className="text-button" onClick={() => setReload((attempt) => attempt + 1)}>Try again</button>
      </div>}
      {!error && current?.nextCursor && <button type="button" className="text-button forum-more" disabled={loading}
        onClick={() => setRequestedPages((count) => count + 1)}>{loading ? "Loading posts…" : "Load more posts"}</button>}
    </div>
    {pickerOpen && <EmojiPickerDialog title="Filter by reaction" closeLabel="Close emoji picker" canUseCustomEmoji
      onClose={closePicker} onSelect={(choice) => {
        filter("emoji" in choice ? choice.emoji : `custom:${choice.customEmojiId}`);
        closePicker();
      }} />}
  </section>;
}
