import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { ChatChannel, ChatPerson, ChatSearchResponse, ChatSearchResult } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon, GroupAvatar } from "./chat-icons";
import { SearchChannelPicker } from "./search-channel-picker";
import { destinationKey, findDestinations } from "./search-destinations";
import type { SearchDestination } from "./search-destinations";

const RESULT_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type SearchState = { key: string } & (
  { response: ChatSearchResponse; error?: never } | { response?: never; error: string }
);
type SearchOption = { key: string } & ({ destination: SearchDestination; message?: never }
  | { destination?: never; message: ChatSearchResult });
type SearchGroup = { label: string; entries: SearchOption[] };

export function Search({ channels, targets, recentKeys, onClose, onOpenConversation, onOpenMessage, onSessionExpired }: {
  channels: ChatChannel[];
  targets: SearchDestination[];
  recentKeys: readonly string[];
  onClose: () => void;
  onOpenConversation: (kind: "channels" | "shared", id: string) => void;
  onOpenMessage: (messageId: string) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const pendingOpen = useRef<AbortController>(null);
  const [text, setText] = useState("");
  const [scope, setScope] = useState("");
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<SearchState>();
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [peopleError, setPeopleError] = useState("");
  const [peopleAttempt, setPeopleAttempt] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string>();
  const [openError, setOpenError] = useState("");
  const [opening, setOpening] = useState(false);
  const query = text.trim();
  const visibleIds = new Set(channels.map(({ id }) => id));
  const channelId = visibleIds.has(scope) ? scope : "";
  const key = JSON.stringify([query, channelId, [...visibleIds].sort(), revision]);
  const current = state?.key === key ? state : undefined;
  const messages = current?.response?.results.filter((result) => visibleIds.has(result.channelId)) ?? [];
  const groups: SearchGroup[] = findDestinations(targets, people, recentKeys, query).map(({ label, entries }) => ({
    label, entries: entries.map((destination) => ({ key: destinationKey(destination), destination })),
  }));
  if (messages.length) groups.push({
    label: "Messages and files", entries: messages.map((message) => ({ key: "message:" + message.messageId, message })),
  });
  const options = groups.flatMap(({ entries }) => entries);
  const active = options.find((option) => option.key === selectedKey) ?? options[0];
  const optionId = (option: SearchOption) => id + "-" + option.key;
  const activeId = active && optionId(active);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    input.current?.focus({ preventScroll: true });
    return () => {
      pendingOpen.current?.abort();
      element?.close();
    };
  }, []);

  useLayoutEffect(() => {
    if (!selectedKey || !activeId) return;
    const option = document.getElementById(activeId);
    if (option && scrollArea.current?.contains(option)) option.scrollIntoView({ block: "nearest" });
  }, [selectedKey, activeId]);

  useEffect(() => {
    const controller = new AbortController();
    api.directMessagePeople(controller.signal).then(({ people: next }) => {
      if (!controller.signal.aborted) setPeople(next);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setPeopleError(messageForError(error, "Could not load teammates."));
    });
    return () => controller.abort();
  }, [peopleAttempt, onSessionExpired]);

  useEffect(() => {
    if (query.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api.searchMessages(query, channelId, controller.signal).then((response) => {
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
  }, [query, channelId, key, onSessionExpired]);

  async function open(option: SearchOption) {
    if (pendingOpen.current) return;
    if (option.message) {
      onOpenMessage(option.message.messageId);
      return;
    }
    const target = option.destination;
    if (target.kind !== "person") {
      onOpenConversation(target.kind === "shared" ? "shared" : "channels", target.id);
      return;
    }
    if (target.conversationId) {
      onOpenConversation("channels", target.conversationId);
      return;
    }
    const controller = new AbortController();
    pendingOpen.current = controller;
    setOpening(true);
    setOpenError("");
    try {
      const { channel } = await api.openDirectMessage(target.id, controller.signal);
      if (!controller.signal.aborted) onOpenConversation("channels", channel.id);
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
      onClose();
      return;
    }
    if (event.target !== input.current || opening || !active || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void open(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = (options.indexOf(active) + step + options.length) % options.length;
      setSelectedKey(options[index].key);
    }
  }

  function resetSelection() {
    setSelectedKey(undefined);
    setOpenError("");
    if (scrollArea.current) scrollArea.current.scrollTop = 0;
  }

  return (
    <dialog className="search-dialog" ref={dialog} aria-labelledby={id + "-title"}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={handleKeys}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="search-controls">
        <header className="search-header">
          <h2 id={id + "-title"}>Search</h2>
          <button type="button" className="icon-button" aria-label="Close search" onClick={onClose}><ChatIcon name="close" /></button>
        </header>
        <div className="search-input-row">
          <ChatIcon name="search" />
          <input ref={input} type="search" role="combobox" aria-label="Search people, channels, messages and files"
            aria-autocomplete="list" aria-controls={id + "-results"} aria-expanded={options.length > 0}
            aria-activedescendant={activeId} placeholder="People, channels, messages, files"
            autoComplete="off" maxLength={200} value={text} readOnly={opening} onChange={(event) => {
              const value = event.currentTarget.value;
              if (value.trim() !== query) {
                setRevision((previous) => previous + 1);
                resetSelection();
              }
              setText(value);
            }} />
        </div>
        <SearchChannelPicker channels={channels} channelId={channelId} onChange={(next) => {
          if (next === channelId) return;
          setScope(next);
          setRevision((previous) => previous + 1);
          resetSelection();
          input.current?.focus({ preventScroll: true });
        }} />
      </div>
      <div className="search-results" ref={scrollArea}>
        <div id={id + "-results"} role="listbox" aria-label="Search results" hidden={!options.length}>
          {groups.map(({ label, entries }) => entries.length > 0 && <div className="search-group" role="group" aria-label={label} key={label}>
            <p className="search-group-label" aria-hidden="true">{label}</p>
            {entries.map((option) => option.destination
              ? <button key={option.key} type="button" className="search-destination" id={optionId(option)} role="option"
                aria-selected={option === active} tabIndex={-1} disabled={opening} onClick={() => void open(option)}>
                <Destination result={option.destination} />
              </button>
              : <SearchResult key={option.key} id={optionId(option)} result={option.message} active={option === active}
                onOpen={() => void open(option)} />)}
          </div>)}
        </div>
        {query.length >= 2 && (current?.error ? <div className="search-error">
          <p role="alert">{current.error}</p>
          <button type="button" className="text-button" onClick={() => setRevision((previous) => previous + 1)}>Try again</button>
        </div> : !current ? <p className="search-status" role="status">Searching messages and files…</p>
          : !messages.length ? <p className="search-status" role="status">No matching messages or files.</p>
          : current.response?.hasMore && <p className="search-status" role="status">Narrow the search to see more message matches.</p>)}
        {!options.length && query.length < 2 && <p className="search-status" role="status">
          {query ? "Keep typing to search messages and files." : "No recent conversations yet."}
        </p>}
        {peopleError && query && !query.startsWith("#") && <div className="search-error">
          <p role="alert">{peopleError}</p>
          <button type="button" className="text-button" onClick={() => {
            setPeopleError("");
            setPeopleAttempt((previous) => previous + 1);
          }}>Try again</button>
        </div>}
        {opening && <p className="sr-only" role="status">Opening conversation…</p>}
        {openError && <p className="search-error" role="alert">{openError}</p>}
      </div>
    </dialog>
  );
}

function Destination({ result }: { result: SearchDestination }) {
  const detail = result.kind === "person" ? "Direct message" : result.detail;
  return <>
    {result.kind === "person" ? <Avatar name={result.name} avatarId={result.avatarId} />
      : result.kind === "group" ? <GroupAvatar />
      : <span className="search-destination-icon" aria-hidden="true">{result.kind === "shared" ? <ChatIcon name="link" /> : "#"}</span>}
    <span className="search-destination-name">{result.name}</span>
    {detail && <span className="search-destination-detail">{detail}</span>}
  </>;
}

function SearchResult({ id, result, active, onOpen }: {
  id: string; result: ChatSearchResult; active: boolean; onOpen: () => void;
}) {
  return (
    <a className="search-result" id={id} role="option" tabIndex={-1} aria-selected={active}
      href={`/messages/${encodeURIComponent(result.messageId)}`} onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen();
      }}>
      <span className="search-result-context">
        <strong>{result.authorName}</strong>
        <span>{result.direct ? result.channelName : "#" + result.channelName}</span>
        {result.threadId && <span>Thread reply</span>}
        <time dateTime={result.createdAt}>{RESULT_TIME.format(new Date(result.createdAt))}</time>
      </span>
      {result.snippet && <span className="search-result-snippet">{result.snippet}</span>}
      {Boolean(result.matchedFilenames?.length) && <span className="search-result-files"><ChatIcon name="file" />
        <span>{result.matchedFilenames?.join(", ")}</span>
      </span>}
    </a>
  );
}
