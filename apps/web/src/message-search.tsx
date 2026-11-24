import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatChannel, ChatSearchResponse, ChatSearchResult } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChatIcon } from "./chat-icons";

const RESULT_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type SearchState = { key: string } & (
  { response: ChatSearchResponse; error?: never } | { response?: never; error: string }
);

export function MessageSearch({ channels, onClose, onOpen, onSessionExpired }: {
  channels: ChatChannel[];
  onClose: () => void;
  onOpen: (messageId: string) => void;
  onSessionExpired: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [scope, setScope] = useState("");
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<SearchState>();
  const query = text.trim();
  const visibleIds = new Set(channels.map(({ id }) => id));
  const channelId = visibleIds.has(scope) ? scope : "";
  const key = JSON.stringify([query, channelId, [...visibleIds].sort(), revision]);
  const current = state?.key === key ? state : undefined;
  const results = current?.response?.results.filter((result) => visibleIds.has(result.channelId));

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    input.current?.focus();
    return () => element?.close();
  }, []);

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

  return (
    <dialog className="search-dialog" ref={dialog} aria-labelledby="message-search-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="search-controls">
        <header className="search-header">
          <h2 id="message-search-title">Search messages</h2>
          <button type="button" className="icon-button" aria-label="Close search" onClick={onClose}><ChatIcon name="close" /></button>
        </header>
        <div className="search-input-row">
          <ChatIcon name="search" />
          <input ref={input} type="search" aria-label="Search messages" placeholder="Search messages and files"
            autoComplete="off" maxLength={200} value={text} onChange={(event) => {
              const value = event.currentTarget.value;
              if (value.trim() !== query) setRevision((previous) => previous + 1);
              setText(value);
            }} />
        </div>
        <label className="search-scope">
          <span>Channel</span>
          <select value={channelId} onChange={(event) => {
            setScope(event.currentTarget.value);
            setRevision((previous) => previous + 1);
          }}>
            <option value="">All local channels</option>
            {channels.map((channel) => <option key={channel.id} value={channel.id}>#{channel.name}</option>)}
          </select>
        </label>
      </div>
      {query.length > 0 && <div className="search-results">
        {query.length < 2 ? <p className="search-status">Enter at least two characters.</p>
          : !current ? <p className="search-status" role="status">Searching…</p>
          : current.error ? <div className="search-error">
            <p role="alert">{current.error}</p>
            <button type="button" className="text-button" onClick={() => setRevision((previous) => previous + 1)}>Try again</button>
          </div>
          : results?.length ? <>
            <p className="search-status" role="status">{current.response?.hasMore
              ? `Showing ${results.length} matches. Narrow your search for other results.`
              : results.length === 1 ? "1 match" : `${results.length} matches`}</p>
            <ul className="search-result-list">{results.map((result) => <li key={result.messageId}>
              <SearchResult result={result} onOpen={onOpen} />
            </li>)}</ul>
          </> : <p className="search-status" role="status">No messages found.</p>}
      </div>}
    </dialog>
  );
}

function SearchResult({ result, onOpen }: { result: ChatSearchResult; onOpen: (messageId: string) => void }) {
  return (
    <a className="search-result" href={`/messages/${encodeURIComponent(result.messageId)}`} onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onOpen(result.messageId);
    }}>
      <span className="search-result-context">
        <strong>{result.authorName}</strong>
        <span>#{result.channelName}</span>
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
