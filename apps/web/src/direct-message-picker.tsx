import { maxDirectMessageRecipients } from "@eldstad/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { api, ApiError, messageForError } from "./api";
import { ChatIcon } from "./chat-icons";

type Person = { id: string; name: string };

export function DirectMessagePicker({ initialRecipients, onClose, onOpen, onSessionExpired }: {
  initialRecipients: readonly string[];
  onClose: () => void;
  onOpen: (channelId: string) => void;
  onSessionExpired: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const request = useRef<AbortController>(null);
  const [people, setPeople] = useState<Person[]>();
  const [selected, setSelected] = useState<Person[]>([]);
  const [query, setQuery] = useState("");
  const [loadError, setLoadError] = useState("");
  const [openError, setOpenError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [opening, setOpening] = useState(false);
  const term = query.trim().toLocaleLowerCase();
  const results = people?.filter(({ name }) => name.toLocaleLowerCase().includes(term)) ?? [];
  const selectedIds = new Set(selected.map(({ id }) => id));
  const selectionFull = selected.length >= maxDirectMessageRecipients;

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      request.current?.abort();
      element?.close();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api.directMessagePeople(controller.signal).then(({ people: next }) => {
      if (controller.signal.aborted) return;
      setPeople(next);
      const preselected = new Set(initialRecipients);
      setSelected(next.filter(({ id }) => preselected.has(id)));
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setLoadError(messageForError(error, "Could not load teammates."));
    });
    return () => controller.abort();
  }, [attempt, initialRecipients, onSessionExpired]);

  function toggle(person: Person) {
    setOpenError("");
    setSelected((previous) => {
      if (previous.some(({ id }) => id === person.id)) return previous.filter(({ id }) => id !== person.id);
      return previous.length < maxDirectMessageRecipients ? [...previous, person] : previous;
    });
    if (query) {
      setQuery("");
      input.current?.focus({ preventScroll: true });
    }
  }

  async function open() {
    if (request.current || !selected.length) return;
    const controller = new AbortController();
    request.current = controller;
    setOpening(true);
    setOpenError("");
    try {
      const recipients = selected.map(({ id }) => id);
      const { channel } = await api.openDirectMessage(recipients.length === 1 ? recipients[0] : recipients, controller.signal);
      if (!controller.signal.aborted) onOpen(channel.id);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setOpenError(messageForError(error, "Could not open this conversation."));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setOpening(false);
    }
  }

  function navigate(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (opening || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const fromInput = event.target === input.current;
    if (event.key === "Enter" && fromInput) {
      event.preventDefault();
      if (!term && selected.length) void open();
      else {
        const match = results.find(({ id }) => !selectionFull || selectedIds.has(id));
        if (match) toggle(match);
      }
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const focused = buttons.findIndex((button) => button === event.target);
    if (!fromInput && focused < 0) return;
    event.preventDefault();
    if (event.key === "ArrowUp" && focused === 0) {
      input.current?.focus();
      return;
    }
    const next = event.key === "ArrowDown" ? buttons[Math.min(focused + 1, buttons.length - 1)]
      : fromInput ? buttons.at(-1) : buttons[focused - 1];
    next?.focus();
  }

  return (
    <dialog className="search-dialog dm-picker" ref={dialog} aria-labelledby="dm-picker-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={navigate}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="search-controls">
        <header className="search-header">
          <h2 id="dm-picker-title">New direct message</h2>
          <button type="button" className="icon-button" aria-label="Close person picker" onClick={onClose}><ChatIcon name="close" /></button>
        </header>
        {initialRecipients.length > 0 && <p className="input-hint">Changing the participant list starts a new conversation.</p>}
        <div className="search-input-row">
          <ChatIcon name="search" />
          <input ref={input} type="search" autoFocus aria-label="Find a teammate" placeholder="Find a teammate"
            autoComplete="off" maxLength={200} readOnly={opening} value={query} onChange={(event) => {
              setOpenError("");
              setQuery(event.currentTarget.value);
            }} />
        </div>
        {selected.length > 0 && <ul className="dm-picker-selected" aria-label="Selected teammates">
          {selected.map((person) => <li key={person.id}>
            <button type="button" disabled={opening} aria-label={"Remove " + person.name} title={person.name} onClick={() => {
              toggle(person);
              input.current?.focus({ preventScroll: true });
            }}><span>{person.name}</span><ChatIcon name="close" /></button>
          </li>)}
        </ul>}
      </div>
      <div className="dm-picker-results">
        {loadError ? <div className="search-error">
          <p role="alert">{loadError}</p>
          <button type="button" className="text-button" onClick={() => {
            setLoadError("");
            setAttempt((value) => value + 1);
          }}>Try again</button>
        </div> : !people ? <p className="search-status" role="status">Loading teammates…</p>
          : results.length ? <ul className="dm-picker-people" ref={list} aria-label="Teammates">
            {results.map((person) => <li key={person.id}>
              <button type="button" className="dm-picker-person" aria-pressed={selectedIds.has(person.id)}
                disabled={opening || (selectionFull && !selectedIds.has(person.id))} onClick={() => toggle(person)}>
                <span className="avatar" aria-hidden="true">{Array.from(person.name.trim())[0]?.toUpperCase()}</span>
                <span>{person.name}</span>
                {selectedIds.has(person.id) && <ChatIcon name="check" />}
              </button>
            </li>)}
          </ul> : <p className="search-status" role="status">{term ? "No teammates match." : "No teammates yet."}</p>}
        {opening && <p className="sr-only" role="status">Opening conversation…</p>}
        {openError && <p className="search-error" role="alert">{openError}</p>}
      </div>
      <footer className="dm-picker-footer">
        {selectionFull && <p role="status">Choose up to {maxDirectMessageRecipients} teammates.</p>}
        <button type="button" className="primary" disabled={!selected.length || opening} onClick={() => void open()}>
          {opening ? "Opening…" : "Open conversation"}
        </button>
      </footer>
    </dialog>
  );
}
