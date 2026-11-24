import type { ChatPerson } from "@eldstad/protocol";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { api, ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon, GroupAvatar } from "./chat-icons";

export type QuickSwitchTarget =
  | { kind: "channel" | "shared" | "group"; id: string; name: string; detail?: string }
  | (ChatPerson & { kind: "person"; conversationId?: string });

export function quickSwitchKey({ kind, id }: QuickSwitchTarget) {
  return `${kind}:${id}`;
}

const INITIAL_RESULT_LIMIT = 8;

function normalize(value: string) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase().replace(/[-_\s]+/gu, " ").trim();
}

function matchRank(target: QuickSwitchTarget, term: string) {
  const name = normalize(target.name);
  if (name === term) return 0;
  if (name.startsWith(term)) return 1;
  if (name.split(" ").some((word) => word.startsWith(term))) return 2;
  if (name.includes(term)) return 3;
  if (term.split(" ").every((word) => name.includes(word))) return 4;
  if (target.kind !== "person" && target.detail && normalize(target.detail).includes(term)) return 5;
  return Infinity;
}

function findTargets(targets: readonly QuickSwitchTarget[], query: string) {
  const channelsOnly = query.startsWith("#");
  const term = normalize(channelsOnly ? query.slice(1) : query);
  return targets.filter(({ kind }) => !channelsOnly || kind === "channel" || kind === "shared")
    .map((target) => ({ target, rank: matchRank(target, term) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((a, b) => a.rank - b.rank || a.target.name.localeCompare(b.target.name))
    .map(({ target }) => target);
}

export function QuickSwitcher({ targets, recentKeys, onClose, onOpen, onSessionExpired }: {
  targets: readonly QuickSwitchTarget[];
  recentKeys: readonly string[];
  onClose: () => void;
  onOpen: (kind: "channels" | "shared", id: string) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const pendingOpen = useRef<AbortController>(null);
  const [people, setPeople] = useState<ChatPerson[]>();
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string>();
  const [loadError, setLoadError] = useState("");
  const [openError, setOpenError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [opening, setOpening] = useState(false);

  const term = query.trim();
  const directory = new Map(targets.map((target) => [quickSwitchKey(target), target]));
  const recent = [...new Set(recentKeys)].flatMap((key) => {
    const target = directory.get(key);
    return target ? [target] : [];
  }).slice(0, INITIAL_RESULT_LIMIT);
  const shownRecent = new Set(recent.map(quickSwitchKey));
  const suggested = [...directory.values()].filter((target) => !shownRecent.has(quickSwitchKey(target)))
    .slice(0, INITIAL_RESULT_LIMIT - recent.length);
  for (const person of people ?? []) {
    const target = { ...person, kind: "person" as const };
    const key = quickSwitchKey(target);
    if (!directory.has(key)) directory.set(key, target);
  }
  const groups = term
    ? [{ label: "", entries: findTargets([...directory.values()], term) }]
    : [{ label: "Recent", entries: recent }, { label: "Conversations", entries: suggested }];
  const results = groups.flatMap(({ entries }) => entries);
  const active = results.find((target) => quickSwitchKey(target) === selectedKey) ?? results[0];
  const optionId = (target: QuickSwitchTarget) => `${id}-${quickSwitchKey(target)}`;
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

  useEffect(() => {
    const controller = new AbortController();
    api.directMessagePeople(controller.signal).then(({ people: next }) => {
      if (!controller.signal.aborted) setPeople(next);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setLoadError(messageForError(error, "Could not load teammates."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useLayoutEffect(() => {
    if (!activeId) return;
    const option = document.getElementById(activeId);
    if (option && list.current?.contains(option)) option.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  async function open(target: QuickSwitchTarget) {
    if (pendingOpen.current) return;
    if (target.kind !== "person") {
      onOpen(target.kind === "shared" ? "shared" : "channels", target.id);
      return;
    }
    if (target.conversationId) {
      onOpen("channels", target.conversationId);
      return;
    }
    const controller = new AbortController();
    pendingOpen.current = controller;
    setOpening(true);
    setOpenError("");
    try {
      const { channel } = await api.openDirectMessage(target.id, controller.signal);
      if (!controller.signal.aborted) onOpen("channels", channel.id);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setOpenError(messageForError(error, "Could not open this conversation."));
    } finally {
      pendingOpen.current = null;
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
    if (event.target !== input.current || opening || !active || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void open(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = (results.indexOf(active) + step + results.length) % results.length;
      setSelectedKey(quickSwitchKey(results[index]));
    }
  }

  return (
    <dialog className="search-dialog quick-switch-dialog" ref={dialog} aria-labelledby={id + "-title"}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={navigate}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="search-controls">
        <header className="search-header">
          <h2 id={id + "-title"}>Quick switcher</h2>
          <button type="button" className="icon-button" aria-label="Close quick switcher" onClick={onClose}><ChatIcon name="close" /></button>
        </header>
        <div className="search-input-row">
          <ChatIcon name="search" />
          <input ref={input} type="search" role="combobox" aria-label="Find a person or conversation"
            aria-autocomplete="list" aria-controls={id + "-results"} aria-expanded={results.length > 0}
            aria-activedescendant={activeId} placeholder="Find a person or conversation"
            autoComplete="off" maxLength={200} value={query} readOnly={opening} onChange={(event) => {
              setSelectedKey(undefined);
              setOpenError("");
              setQuery(event.currentTarget.value);
            }} />
        </div>
      </div>
      <div className="quick-switch-results">
        <ul className="quick-switch-list" role="listbox" id={id + "-results"} ref={list} aria-label="Conversations" hidden={!results.length}>
          {groups.map(({ label, entries }) => entries.length > 0 && (
            <Fragment key={label}>
              {label && <li className="quick-switch-group" role="presentation" aria-hidden="true">{label}</li>}
              {entries.map((target) => (
                <li key={quickSwitchKey(target)} role="presentation">
                  <button type="button" className="quick-switch-option" id={optionId(target)} role="option"
                    aria-selected={target === active} tabIndex={-1} disabled={opening} onClick={() => void open(target)}>
                    {target.kind === "person"
                      ? <Avatar name={target.name} avatarId={target.avatarId} />
                      : target.kind === "group" ? <GroupAvatar />
                      : <span className="quick-switch-icon" aria-hidden="true">{target.kind === "shared" ? <ChatIcon name="link" /> : "#"}</span>}
                    <span className="quick-switch-name">{target.name}</span>
                    {target.kind !== "person" && target.detail && <span className="quick-switch-detail">{target.detail}</span>}
                  </button>
                </li>
              ))}
            </Fragment>
          ))}
        </ul>
        {!results.length && <p className="search-status" role="status">
          {term && !term.startsWith("#") && !people && !loadError ? "Looking up teammates…"
            : term ? "No matches." : "No conversations yet."}
        </p>}
        {loadError && <div className="search-error">
          <p role="alert">{loadError}</p>
          <button type="button" className="text-button" onClick={() => {
            setLoadError("");
            setAttempt((value) => value + 1);
            input.current?.focus();
          }}>Try again</button>
        </div>}
        {opening && <p className="search-status" role="status">Opening conversation…</p>}
        {openError && <p className="search-error" role="alert">{openError}</p>}
      </div>
    </dialog>
  );
}
