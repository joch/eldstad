import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { maxDirectMessageRecipients } from "@eldstad/protocol";
import type { ChatChannel, ChatPerson, ChatSearchResponse, ChatSearchResult, ChatUser } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon, GroupAvatar } from "./chat-icons";
import { SearchFilterOptions, SearchFiltersPanel, searchFilterFields, withSearchFilter } from "./search-filters-panel";
import type { SearchFilterField } from "./search-filters-panel";
import { emptySearchFilters, searchDateOptions, searchRequestFilters } from "./search-filters";
import type { SearchFilters } from "./search-filters";
import { destinationKey, findDestinations, normalizeSearchText } from "./search-destinations";
import type { SearchDestination } from "./search-destinations";
import { useLocalCalendarDays, useTimeFormatters } from "./time-format";

type SearchState = { key: string } & (
  { response: ChatSearchResponse; error?: never } | { response?: never; error: string }
);
export type SearchDraft = { key: string; label: string; text: string };
export type SearchView = { text: string; filters: SearchFilters; selectedKey?: string; scrollTop?: number };

type SearchOption = { key: string } & (
  { destination: SearchDestination; message?: never; draft?: never }
  | { destination?: never; message: ChatSearchResult; draft?: never }
  | { destination?: never; message?: never; draft: SearchDraft }
);
type SearchGroup = { label: string; entries: SearchOption[] };

export function Search({ channels, targets, recentKeys, currentKey, drafts = [], initialRecipients, initialChannelId, viewer, restore,
  onClose, onOpenConversation, onOpenMessage, onOpenDraft, onOpenProfile, onSessionExpired }: {
  channels: ChatChannel[];
  targets: SearchDestination[];
  recentKeys: readonly string[];
  currentKey?: string;
  drafts?: readonly SearchDraft[];
  initialRecipients?: readonly string[];
  initialChannelId?: string;
  viewer: Pick<ChatUser, "id" | "name">;
  restore?: SearchView;
  onClose: () => void;
  onOpenConversation: (kind: "channels" | "shared", id: string, restore?: SearchView) => void;
  onOpenMessage: (messageId: string, restore: SearchView) => void;
  onOpenDraft?: (draft: SearchDraft, restore: SearchView) => void;
  onOpenProfile?: (person: ChatPerson, opener: HTMLElement) => void;
  onSessionExpired: () => void;
}) {
  const { today } = useLocalCalendarDays();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const filtersButton = useRef<HTMLButtonElement>(null);
  const filterBar = useRef<HTMLDivElement>(null);
  const quickFilterButtons = useRef<Partial<Record<SearchFilterField, HTMLButtonElement | null>>>({});
  const filterScroll = useRef<number | null>(null);
  const scrollBeforeAdvanced = useRef(0);
  const pendingOpen = useRef<AbortController>(null);
  const continueSearch = useRef(restore);
  const returnToFiltersButton = useRef(false);
  const [text, setText] = useState(restore?.text ?? "");
  const [filters, setFilters] = useState(() => restore?.filters
    ?? (initialChannelId ? { ...emptySearchFilters, channelId: initialChannelId } : emptySearchFilters));
  const [quickFilter, setQuickFilter] = useState<SearchFilterField>();
  const [pendingFilters, setPendingFilters] = useState<SearchFilters>();
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<SearchState>();
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [selectedRecipients, setSelectedRecipients] = useState<readonly string[]>(initialRecipients ?? []);
  const [peopleError, setPeopleError] = useState("");
  const [peopleAttempt, setPeopleAttempt] = useState(0);
  const [selectedKey, setSelectedKey] = useState(restore?.selectedKey);
  const [openError, setOpenError] = useState("");
  const [opening, setOpening] = useState(false);
  const query = text.trim();
  const directMode = initialRecipients !== undefined;
  const recipients = people.filter(({ id }) => selectedRecipients.includes(id));
  const visibleIds = new Set(channels.map(({ id }) => id));
  const channelChoices = [{ id: "", label: channels.some(({ direct }) => direct) ? "All local conversations" : "All local channels" },
    ...channels.map(({ id, name, direct }) => ({ id, label: direct ? name : "#" + name }))];
  const authorChoices = [{ id: "", label: "Anyone" }, { id: viewer.id, label: viewer.name + " (you)" },
    ...people.filter(({ id }) => id !== viewer.id).map(({ id, name }) => ({ id, label: name }))];
  const filterChoices = { channelId: channelChoices, authorId: authorChoices, date: searchDateOptions };
  const hasFilters = Boolean(filters.channelId || filters.authorId || filters.date || filters.hasFile);
  const requestSelection = pendingFilters ?? filters;
  const requestFilters = useMemo(() => searchRequestFilters(requestSelection), [requestSelection]);
  const shouldSearch = !directMode && (query.length >= 2 || (!query && Object.keys(requestFilters).length > 0));
  const key = JSON.stringify([query, requestFilters, [...visibleIds].sort(), revision]);
  const current = state?.key === key ? state : undefined;
  const messages = current?.response?.results.filter((result) => visibleIds.has(result.channelId)) ?? [];
  const groups: SearchGroup[] = hasFilters ? [] : findDestinations(directMode ? [] : targets, people, recentKeys, directMode ? "@" + query.replace(/^@/, "") : query, currentKey)
    .map(({ label, entries }) => ({
    label: directMode ? "Teammates" : label, entries: entries.map((destination) => ({ key: destinationKey(destination), destination })),
  }));
  if (!directMode && !hasFilters && onOpenDraft && drafts.length) {
    const term = normalizeSearchText(query);
    const matches = term ? drafts.filter(({ label, text: body }) =>
      normalizeSearchText(label).includes(term) || normalizeSearchText(body).includes(term)) : drafts;
    groups.unshift({ label: "Drafts", entries: matches.map((draft) => ({ key: "draft:" + draft.key, draft })) });
  }
  if (messages.length) groups.push({
    label: "Messages and files", entries: messages.map((message) => ({ key: "message:" + message.messageId, message })),
  });
  const options = groups.flatMap(({ entries }) => entries);
  const active = options.find((option) => option.key === selectedKey) ?? options[0];
  const optionId = (option: SearchOption) => id + "-" + option.key;
  const activeId = active && optionId(active);
  const enterLabel = active?.message ? "Open message" : active?.draft ? "Resume draft"
    : active?.destination?.kind === "person" && !active.destination.conversationId
      ? onOpenProfile ? "View profile" : "Message"
      : "Open conversation";

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    if (continueSearch.current) scrollArea.current?.focus({ preventScroll: true });
    else input.current?.focus({ preventScroll: true });
    const viewport = window.visualViewport;
    function fitViewport() {
      if (!viewport || !element) return;
      element.style.setProperty("--search-viewport-height", `${viewport.height}px`);
      element.style.setProperty("--search-viewport-top", `${viewport.offsetTop}px`);
    }
    fitViewport();
    viewport?.addEventListener("resize", fitViewport);
    viewport?.addEventListener("scroll", fitViewport);
    return () => {
      pendingOpen.current?.abort();
      viewport?.removeEventListener("resize", fitViewport);
      viewport?.removeEventListener("scroll", fitViewport);
      element?.close();
    };
  }, []);

  useLayoutEffect(() => {
    const previous = continueSearch.current;
    if (previous) {
      if (shouldSearch && !current) return;
      continueSearch.current = undefined;
      if (scrollArea.current) scrollArea.current.scrollTop = previous.scrollTop ?? 0;
      const focus = activeId && document.getElementById(activeId);
      if (focus && document.activeElement === scrollArea.current) focus.focus({ preventScroll: true });
      return;
    }
    if (filterScroll.current !== null) {
      if (pendingFilters || (shouldSearch && !current?.response)) return;
      if (scrollArea.current) scrollArea.current.scrollTop = filterScroll.current;
      filterScroll.current = null;
      return;
    }
    if (!selectedKey || !activeId || pendingFilters) return;
    const option = document.getElementById(activeId);
    if (option && scrollArea.current?.contains(option)) option.scrollIntoView({ block: "nearest" });
  }, [selectedKey, activeId, shouldSearch, current, pendingFilters]);

  useLayoutEffect(() => {
    if (!pendingFilters && returnToFiltersButton.current) {
      returnToFiltersButton.current = false;
      filtersButton.current?.focus({ preventScroll: true });
    }
  }, [pendingFilters]);

  useEffect(() => {
    if (!quickFilter) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !filterBar.current?.contains(event.target)) setQuickFilter(undefined);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [quickFilter]);

  useEffect(() => {
    const controller = new AbortController();
    api.directMessagePeople(controller.signal).then(({ people: next }) => {
      if (!controller.signal.aborted) {
        setPeople(next);
        setSelectedRecipients((current) => current.filter((id) => next.some((person) => person.id === id)));
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setPeopleError(messageForError(error, "Could not load teammates."));
    });
    return () => controller.abort();
  }, [peopleAttempt, onSessionExpired]);

  useEffect(() => {
    if (!shouldSearch) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api.searchMessages(query, requestFilters, controller.signal).then((response) => {
        if (!controller.signal.aborted) setState({ key, response });
      }).catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) onSessionExpired();
        else setState({ key, error: messageForError(error, "Could not search messages. Try again.") });
      });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [shouldSearch, query, requestFilters, key, onSessionExpired]);

  async function open(option: SearchOption) {
    if (pendingOpen.current) return;
    const view = { text, filters, selectedKey: option.key, scrollTop: scrollArea.current?.scrollTop };
    if (option.draft) {
      onOpenDraft?.(option.draft, view);
      return;
    }
    if (option.message) {
      onOpenMessage(option.message.messageId, view);
      return;
    }
    const target = option.destination;
    if (target.kind !== "person") {
      onOpenConversation(target.kind === "shared" ? "shared" : "channels", target.id, view);
      return;
    }
    if (directMode) {
      toggleRecipient(target.id);
      return;
    }
    if (target.conversationId) {
      onOpenConversation("channels", target.conversationId, view);
      return;
    }
    if (onOpenProfile && input.current) {
      onOpenProfile(target, input.current);
      return;
    }
    await openDirect([target.id], view);
  }

  function toggleRecipient(id: string) {
    setOpenError("");
    setSelectedRecipients((current) => current.includes(id) ? current.filter((key) => key !== id)
      : current.length < maxDirectMessageRecipients ? [...current, id] : current);
    setText("");
    setSelectedKey(undefined);
    input.current?.focus({ preventScroll: true });
  }

  async function openDirect(ids: readonly string[], restore?: SearchView) {
    if (!ids.length || pendingOpen.current) return;
    const controller = new AbortController();
    pendingOpen.current = controller;
    setOpening(true);
    setOpenError("");
    try {
      const { channel } = await api.openDirectMessage(ids.length === 1 ? ids[0] : [...ids], controller.signal);
      if (!controller.signal.aborted) onOpenConversation("channels", channel.id, restore);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setOpenError(messageForError(error, "Could not open this conversation."));
    } finally {
      pendingOpen.current = null;
      if (!controller.signal.aborted) setOpening(false);
    }
  }

  function handleKeys(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      if (quickFilter) closeQuickFilter();
      else onClose();
      return;
    }
    const inInput = event.target === input.current;
    const inResults = !directMode && event.target instanceof HTMLElement
      && (event.target === scrollArea.current || Boolean(scrollArea.current?.contains(event.target.closest('[role="option"]'))));
    if ((!inInput && !inResults) || opening || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const focusedOption = inResults ? options.find((option) => optionId(option) === (event.target as HTMLElement).id) : undefined;
    const selected = focusedOption ?? active;
    if (event.key === "Enter") {
      event.preventDefault();
      if (directMode && !query && recipients.length) void openDirect(recipients.map(({ id }) => id));
      else if (selected) void open(selected);
    } else if (selected && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = (options.indexOf(selected) + step + options.length) % options.length;
      const next = options[index];
      setSelectedKey(next.key);
      if (inResults) document.getElementById(optionId(next))?.focus();
    }
  }

  function resetSelection() {
    continueSearch.current = undefined;
    filterScroll.current = null;
    setSelectedKey(undefined);
    setOpenError("");
    if (scrollArea.current) scrollArea.current.scrollTop = 0;
  }

  function closeQuickFilter() {
    if (quickFilter) quickFilterButtons.current[quickFilter]?.focus({ preventScroll: true });
    setQuickFilter(undefined);
  }

  function applyQuickFilter(field: SearchFilterField, value: string) {
    if (filters[field] === value) return;
    continueSearch.current = undefined;
    filterScroll.current = scrollArea.current?.scrollTop ?? 0;
    setOpenError("");
    setFilters(withSearchFilter(filters, field, value));
  }

  function closeFilters(apply = false) {
    continueSearch.current = undefined;
    filterScroll.current = scrollBeforeAdvanced.current;
    if (apply && pendingFilters) {
      setOpenError("");
      setFilters(pendingFilters);
    }
    returnToFiltersButton.current = true;
    setPendingFilters(undefined);
  }

  function renderPeopleError() {
    return <div className="search-error">
      <p role="alert">{peopleError}</p>
      <button type="button" className="text-button" onClick={() => {
        setPeopleError("");
        setPeopleAttempt((previous) => previous + 1);
      }}>Try again</button>
    </div>;
  }

  const resultCount = current?.response && !current.response.hasMore
    ? `${messages.length} ${messages.length === 1 ? "result" : "results"}` : undefined;

  return (
    <dialog className="search-dialog" ref={dialog} aria-labelledby={id + (pendingFilters ? "-filters-title" : "-title")}
      data-filter-panel={Boolean(pendingFilters) || undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (pendingFilters) closeFilters();
        else if (quickFilter) closeQuickFilter();
        else onClose();
      }}
      onKeyDown={handleKeys}
      onClick={(event) => { if (event.target === event.currentTarget) { if (pendingFilters) closeFilters(); else onClose(); } }}>
      <div className="search-controls" data-palette={!directMode || undefined} hidden={Boolean(pendingFilters)}>
        <header className="search-header">
          <h2 className={directMode ? undefined : "sr-only"} id={id + "-title"}>{directMode ? "New direct message" : "Search"}</h2>
          <button type="button" className="icon-button" aria-label="Close search" title="Close search" onClick={onClose}><ChatIcon name="close" /></button>
        </header>
        <div className="search-input-row">
          <ChatIcon name="search" />
          <input ref={input} type="search" role="combobox" aria-label={directMode ? "Find teammates" : "Search people, channels, drafts, messages and files"}
            aria-autocomplete="list" aria-controls={id + "-results"} aria-expanded={options.length > 0}
            aria-activedescendant={activeId} placeholder={directMode ? "Find teammates" : "Search workspace"}
            enterKeyHint={directMode ? "done" : "search"}
            autoComplete="off" maxLength={200} value={text} readOnly={opening} onChange={(event) => {
              const value = event.currentTarget.value;
              if (value.trim() !== query) {
                setRevision((previous) => previous + 1);
                resetSelection();
              }
              setText(value);
            }} />
        </div>
        {directMode && recipients.length > 0 && <ul className="dm-picker-selected" aria-label="Selected teammates">
          {recipients.map(({ id, name }) => <li key={id}>
            <button type="button" disabled={opening} aria-label={`Remove ${name}`} onClick={() => toggleRecipient(id)}>
              <span>{name}</span><ChatIcon name="close" />
            </button>
          </li>)}
        </ul>}
        {!directMode && <div className="search-filter-bar" ref={filterBar} onBlur={(event) => {
          const next = event.relatedTarget;
          if (next && next !== dialog.current && !event.currentTarget.contains(next)) setQuickFilter(undefined);
        }}>
          <div className="search-filter-chips">
            {searchFilterFields.map(({ key, label, unavailable }) => {
              const active = filters[key];
              const value = active ? filterChoices[key].find(({ id }) => id === active)?.label ?? unavailable : "";
              return <div key={key} className="search-filter-chip" data-active={Boolean(active) || undefined}>
                <button type="button" className="search-filter-chip-trigger"
                  ref={(button) => { quickFilterButtons.current[key] = button; }} title={value || undefined}
                  aria-label={value ? `${label}: ${value}` : label}
                  aria-description={key === "channelId" && !value ? channelChoices[0].label : undefined}
                  aria-expanded={quickFilter === key} aria-controls={quickFilter === key ? id + "-quick-filter" : undefined}
                  onClick={() => {
                    input.current?.blur();
                    if (quickFilter === key) closeQuickFilter();
                    else setQuickFilter(key);
                  }}>
                  <span>{value || label}</span><ChatIcon name="chevronDown" />
                </button>
                {active && <button type="button" className="search-filter-chip-clear"
                  aria-label={`Clear ${label.toLowerCase()} filter`} onClick={() => {
                    quickFilterButtons.current[key]?.focus({ preventScroll: true });
                    setQuickFilter(undefined);
                    applyQuickFilter(key, "");
                  }}><ChatIcon name="close" /></button>}
              </div>;
            })}
            <button type="button" className="icon-button search-filter-trigger" ref={filtersButton}
              aria-label={filters.hasFile ? "More filters, Has file active" : "More filters"} title="More filters"
              data-active={filters.hasFile || undefined} onClick={() => {
                scrollBeforeAdvanced.current = scrollArea.current?.scrollTop ?? 0;
                input.current?.blur();
                setQuickFilter(undefined);
                setPendingFilters(filters);
              }}>
              <ChatIcon name="filter" />
              {filters.hasFile && <span>Has file</span>}
            </button>
          </div>
          {quickFilter && <div className="search-quick-filter" id={id + "-quick-filter"}>
            <SearchFilterOptions key={quickFilter} field={quickFilter} choices={filterChoices[quickFilter]}
              value={filters[quickFilter]} onChoose={(value) => {
                applyQuickFilter(quickFilter, value);
                closeQuickFilter();
              }}>
              {quickFilter === "authorId" && peopleError && renderPeopleError()}
            </SearchFilterOptions>
          </div>}
        </div>}
      </div>
      {pendingFilters && <SearchFiltersPanel titleId={id + "-filters-title"} pending={pendingFilters}
        channelChoices={channelChoices} authorChoices={authorChoices} resultCount={resultCount}
        onChange={setPendingFilters} onBack={() => closeFilters()} onApply={() => closeFilters(true)} />}
      <div className="search-results" ref={scrollArea} tabIndex={-1} aria-label="Search results" hidden={Boolean(pendingFilters)}>
        <div id={id + "-results"} role="listbox" aria-label="Search results" aria-multiselectable={directMode || undefined} hidden={!options.length}>
          {groups.map(({ label, entries }) => entries.length > 0 && <div className="search-group" role="group" aria-label={label} key={label}>
            <p className="search-group-label" aria-hidden="true">{label}</p>
            {entries.map((option) => {
              if (option.message) return <SearchResult key={option.key} id={optionId(option)} result={option.message}
                query={query} active={option === active} today={today} onOpen={() => void open(option)} />;
              const selectedRecipient = Boolean(option.destination && selectedRecipients.includes(option.destination.id));
              return <button key={option.key} type="button" className="search-destination" id={optionId(option)} role="option"
                aria-selected={directMode ? selectedRecipient : option === active}
                data-active={directMode && option === active || undefined}
                tabIndex={-1} disabled={opening || (directMode && selectedRecipients.length >= maxDirectMessageRecipients
                  && !selectedRecipient)} onClick={() => void open(option)}>
                {option.destination ? <Destination result={option.destination} openProfiles={Boolean(onOpenProfile) && !directMode} />
                  : <DraftDestination draft={option.draft} />}
              </button>;
            })}
          </div>)}
        </div>
        {shouldSearch && (current?.error ? <div className="search-error">
          <p role="alert">{current.error}</p>
          <button type="button" className="text-button" onClick={() => setRevision((previous) => previous + 1)}>Try again</button>
        </div> : !current ? <p className="search-status" role="status">Searching messages and files…</p>
          : !messages.length ? <p className="search-status" role="status">{hasFilters
            ? "No matches. Try changing a filter." : "No matching messages or files."}</p>
          : current.response?.hasMore && <p className="search-status" role="status">Narrow the search to see more message matches.</p>)}
        {!options.length && !shouldSearch && !peopleError && <p className="search-status" role="status">
          {directMode ? "No matching teammates." : query ? "Keep typing to search messages and files." : "No recent conversations yet."}
        </p>}
        {peopleError && quickFilter !== "authorId" && (directMode || query && !query.startsWith("#")) && renderPeopleError()}
        {opening && <p className="sr-only" role="status">Opening conversation…</p>}
        {openError && <p className="search-error" role="alert">{openError}</p>}
      </div>
      {!directMode && !pendingFilters && !quickFilter && options.length > 0 && <footer className="search-keys" aria-hidden="true">
        <span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span><span><kbd>↵</kbd> {enterLabel}</span><span><kbd>Esc</kbd> Close</span>
      </footer>}
      {directMode && <footer className="dm-picker-footer">
        {Boolean(initialRecipients?.length) && <p>Changing the participants opens a separate conversation.</p>}
        <button type="button" className="primary" disabled={opening || !recipients.length}
          onClick={() => void openDirect(recipients.map(({ id }) => id))}>{opening ? "Opening…" : "Open direct message"}</button>
      </footer>}
    </dialog>
  );
}

function DraftDestination({ draft }: { draft: SearchDraft }) {
  const preview = draft.text.trim().replace(/\s+/gu, " ");
  return <>
    <span className="search-destination-icon"><ChatIcon name="edit" /></span>
    <span className="search-draft-copy">
      <strong className="search-destination-name">{draft.label}</strong>
      <span className="search-draft-preview">{preview.length > 160 ? preview.slice(0, 160).trimEnd() + "…" : preview}</span>
    </span>
  </>;
}

function Destination({ result, openProfiles }: { result: SearchDestination; openProfiles: boolean }) {
  const detail = result.kind === "person" ? openProfiles && !result.conversationId ? "Member profile" : "Direct message" : result.detail ?? (result.forum ? "Forum" : undefined);
  return <>
    {result.kind === "person" ? <Avatar name={result.name} avatarId={result.avatarId} />
      : result.kind === "group" ? <GroupAvatar />
      : <span className="search-destination-icon" aria-hidden="true">{result.kind === "shared" || result.federated ? <ChatIcon name="link" />
        : <ChatIcon name={result.forum ? "messages" : "conversation"} />}</span>}
    <span className="search-destination-name">{result.name}</span>
    {detail && <span className="search-destination-detail">{detail}</span>}
    {result.unread && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>}
  </>;
}

function highlightedText(text: string, matches: readonly { start: number; end: number }[] = []) {
  let cursor = 0;
  const parts: ReactNode[] = [];
  for (const { start, end } of matches) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end <= start || end > text.length) continue;
    parts.push(text.slice(cursor, start), <mark key={start}>{text.slice(start, end)}</mark>);
    cursor = end;
  }
  return [...parts, text.slice(cursor)];
}

function filenameHighlights(filename: string, query: string) {
  const terms = new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  return Array.from(filename.matchAll(/[\p{L}\p{N}]+/gu)).flatMap(({ 0: word, index }) =>
    terms.has(word.toLowerCase()) ? [{ start: index, end: index + word.length }] : []);
}

function SearchResult({ id, result, query, active, today, onOpen }: {
  id: string; result: ChatSearchResult; query: string; active: boolean; today: string; onOpen: () => void;
}) {
  const { dateTime, time } = useTimeFormatters();
  const created = new Date(result.createdAt);
  const timestamp = dateTime.format(created);
  const filenames = result.attachmentFilenames ?? result.matchedFilenames ?? [];
  return (
    <a className="search-result" id={id} role="option" tabIndex={-1} aria-selected={active}
      href={`/messages/${encodeURIComponent(result.messageId)}`} onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen();
      }}>
      <Avatar name={result.authorName} />
      <span className="search-result-body">
        <span className="search-result-context">
          <strong>{result.authorName}</strong>
          <span>{result.direct ? result.channelName : "#" + result.channelName}</span>
          {result.threadId && <span>Thread reply</span>}
          <time dateTime={result.createdAt} title={timestamp} aria-label={timestamp}>
            {created.toDateString() === today ? time.format(created) : timestamp}
          </time>
        </span>
        {result.snippet && <span className="search-result-snippet">{highlightedText(result.snippet, result.snippetMatches)}</span>}
        {filenames.length > 0 && <span className="search-result-files"><ChatIcon name="file" />
          <span>{filenames.map((name, index) => <Fragment key={index}>{index > 0 && ", "}
            {highlightedText(name, result.matchedFilenames?.includes(name) ? filenameHighlights(name, query) : [])}
          </Fragment>)}</span>
        </span>}
      </span>
    </a>
  );
}
