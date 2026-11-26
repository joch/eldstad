import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { carryMessageReferences, messageReferenceLimit } from "@eldstad/protocol";
import type { ChatPerson, MessageReference, MessageReferenceChoices } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { isCodeAtEnd } from "./message-code";

type Caret = { start: number; end: number };
type Token = { kind: "user" | "channel"; start: number; end: number; query: string };
type ReferenceOption = (ChatPerson & { kind: "user" | "channel" | "agent" })
  | (NonNullable<MessageReferenceChoices["roles"]>[number] & { kind: "role" })
  | { kind: "personal-agent"; id: "personal"; name: string };
type OptionGroup = { label: string; options: ReferenceOption[] };
const MAX_DRAFT_LENGTH = 4000;
const EMPTY_REFERENCES: MessageReference[] = [];
const QUERY = /(^|[\s([{])([@#])([\p{L}\p{M}\p{N}_-]*)$/u;
const TOKEN_SUFFIX = /^[\p{L}\p{M}\p{N}_-]*/u;

function tokenAt(text: string, caret: Caret | undefined, references: MessageReference[]): Token | undefined {
  if (!caret || caret.start !== caret.end) return;
  const before = text.slice(0, caret.start);
  const match = QUERY.exec(before);
  if (!match || isCodeAtEnd(before)) return;
  const [, boundary, indicator, query] = match;
  const start = match.index + boundary.length;
  const end = caret.start + (TOKEN_SUFFIX.exec(text.slice(caret.start))?.[0].length ?? 0);
  if (references.some((reference) => reference.start < end && reference.end > start)) return;
  return { kind: indicator === "@" ? "user" : "channel", start, end, query };
}

function previewText(text: string, references: MessageReference[]) {
  let offset = 0;
  const chips = references.map(({ start, end, kind }) => {
    const preceding = text.slice(offset, start);
    offset = end;
    return <Fragment key={start}>{preceding}<span className="message-reference" data-reference-kind={kind}>{text.slice(start, end)}</span></Fragment>;
  });
  return <>{chips}{text.slice(offset)}{text.endsWith("\n") && "\u200b"}</>;
}

function optionGroups(choices: MessageReferenceChoices | undefined, token: Token, allowAgentMentions: boolean,
  personalName: string | undefined): OptionGroup[] {
  const term = token.query.toLocaleLowerCase();
  const matches = (name: string) => name.toLocaleLowerCase().includes(term);
  if (token.kind === "channel") return [{ label: "Channels", options: (choices?.channels ?? []).filter(({ name }) => matches(name))
    .slice(0, 8).map((channel) => ({ ...channel, kind: "channel" })) }];

  const personal = personalName && matches(personalName) ? personalName : undefined;
  const roles = (choices?.roles ?? []).filter(({ name, handle }) => matches(name) || matches(handle));
  const agents = allowAgentMentions ? (choices?.agents ?? []).filter(({ name }) => matches(name)).slice(0, 1) : [];
  const people = (choices?.users ?? []).filter(({ name }) => matches(name));
  const available = 8 - agents.length - Number(Boolean(personal));
  const shownPeople = people.slice(0, available - Math.min(roles.length, 3));
  const groups: OptionGroup[] = [
    { label: "People", options: shownPeople.map((person) => ({ ...person, kind: "user" })) },
    { label: "Roles", options: roles.slice(0, available - shownPeople.length).map((role) => ({ ...role, kind: "role" })) },
  ];
  const agentGroup: OptionGroup = { label: "Agents", options: agents.map((agent) => ({ ...agent, kind: "agent" })) };
  if (agents.some(({ name }) => name.toLocaleLowerCase() === term)) groups.unshift(agentGroup);
  else if (agents.length) groups.push(agentGroup);
  if (personal) {
    const option: OptionGroup = { label: "Your agent", options: [{ kind: "personal-agent", id: "personal", name: personal }] };
    if (personal.toLocaleLowerCase() === term) groups.unshift(option);
    else groups.push(option);
  }
  return groups;
}

export function ReferenceTextarea({ label, placeholder, text, references = EMPTY_REFERENCES, channelId, readOnly,
  onChange, onSubmit, onSessionExpired, allowAgentMentions = false, personalAgent, focusAtEnd = false, rows = 1, maxLength = MAX_DRAFT_LENGTH }: {
  label: string;
  placeholder?: string;
  text: string;
  references?: MessageReference[];
  channelId?: string;
  readOnly: boolean;
  onChange: (text: string, references: MessageReference[]) => void;
  onSubmit?: () => void;
  onSessionExpired: () => void;
  allowAgentMentions?: boolean;
  personalAgent?: { name: string; onSelect: () => void };
  focusAtEnd?: boolean | object;
  rows?: number;
  maxLength?: number;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const restoreCaret = useRef<number | undefined>(undefined);
  const id = useId();
  const [caret, setCaret] = useState<Caret>();
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [highlight, setHighlight] = useState<{ key: string; index: number }>();
  const [choices, setChoices] = useState<{ channelId: string; values?: MessageReferenceChoices }>();
  const hasReferenceRoom = references.length < messageReferenceLimit;
  const token = (channelId && hasReferenceRoom || personalAgent) && !readOnly && !composing
    ? tokenAt(text, caret, references) : undefined;
  const tokenKey = token && String(token.start) + ":" + token.kind + ":" + token.query;
  const opened = Boolean(tokenKey && tokenKey !== dismissed);
  const waitingForChoices = Boolean(channelId && hasReferenceRoom && choices?.channelId !== channelId);
  const groups = opened && token
    ? optionGroups(hasReferenceRoom && choices?.channelId === channelId ? choices?.values : undefined, token,
      allowAgentMentions, personalAgent?.name) : [];
  const options = groups.flatMap(({ options }) => options);
  const active = Math.min(Math.max(0, options.length - 1), highlight?.key === tokenKey ? highlight?.index ?? 0 : 0);
  const showList = opened && options.length > 0;
  const showPreview = references.length > 0 && !composing;

  function syncPreview() {
    const input = field.current;
    const layer = preview.current;
    if (!input || !layer) return;
    layer.style.width = input.clientWidth + "px";
    layer.style.height = input.offsetHeight + "px";
    layer.scrollTop = input.scrollTop;
    layer.scrollLeft = input.scrollLeft;
  }

  function fitInput() {
    const input = field.current;
    if (input && rows === 1 && !CSS.supports("field-sizing", "content")) {
      input.style.height = "0px";
      input.style.height = input.scrollHeight + "px";
    }
  }

  useLayoutEffect(() => { fitInput(); syncPreview(); }, [text, showPreview]);

  useLayoutEffect(() => {
    const input = field.current;
    if (!focusAtEnd || !input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [focusAtEnd]);

  useLayoutEffect(() => {
    const input = field.current;
    if (!input) return;
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth !== width) {
        fitInput();
        width = input.clientWidth;
      }
      syncPreview();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!opened || !channelId || !hasReferenceRoom) return;
    const controller = new AbortController();
    void api.messageReferenceChoices(channelId, controller.signal).then((values) => {
      if (!controller.signal.aborted) setChoices({ channelId, values });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setChoices({ channelId });
    });
    return () => controller.abort();
  }, [opened, channelId, hasReferenceRoom, onSessionExpired]);

  useLayoutEffect(() => {
    const offset = restoreCaret.current;
    const element = field.current;
    if (offset === undefined || !element) return;
    restoreCaret.current = undefined;
    element.focus();
    element.setSelectionRange(offset, offset);
  }, [text, references]);

  useEffect(() => {
    if (showList) list.current?.querySelectorAll('[role="option"]').item(active)?.scrollIntoView({ block: "nearest" });
  }, [active, showList, tokenKey]);

  function updateCaret(element: HTMLTextAreaElement) {
    const { selectionStart: start, selectionEnd: end } = element;
    setCaret((previous) => previous?.start === start && previous.end === end ? previous : { start, end });
  }

  function choose(choice: ReferenceOption) {
    if (!token) return;
    if (choice.kind === "personal-agent") {
      if (!personalAgent) return;
      const next = text.slice(0, token.start) + text.slice(token.end);
      onChange(next, carryMessageReferences(text, next, references));
      setDismissed(tokenKey);
      personalAgent.onSelect();
      return;
    }
    const referenceText = choice.kind === "channel" ? `#${choice.name}` : `@${choice.kind === "role" ? choice.handle : choice.name}`;
    const suffix = text.slice(token.end);
    const space = /^[\s.,!?;:)\]}]/u.test(suffix) ? "" : " ";
    const next = text.slice(0, token.start) + referenceText + space + suffix;
    if (next.length > maxLength) return;
    const reference = { kind: choice.kind, id: choice.id, start: token.start, end: token.start + referenceText.length };
    const kept = carryMessageReferences(text, next, references);
    restoreCaret.current = reference.end + space.length;
    setCaret({ start: restoreCaret.current, end: restoreCaret.current });
    setDismissed(tokenKey);
    onChange(next, [...kept, reference].sort((left, right) => left.start - right.start));
  }

  function handleKeys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || composing) return;
    if (opened && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(tokenKey);
      return;
    }
    if (showList && (event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && tokenKey) {
      event.preventDefault();
      const next = active + (event.key === "ArrowDown" ? 1 : -1);
      setHighlight({ key: tokenKey, index: (next + options.length) % options.length });
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && (showList || onSubmit)) {
      event.preventDefault();
      if (showList) choose(options[active]);
      else if (!opened || !waitingForChoices) onSubmit?.();
    }
  }

  return <div className="reference-field" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setCaret(undefined);
  }}>
    {showPreview && <div className="reference-preview" ref={preview} aria-hidden="true">{previewText(text, references)}</div>}
    <textarea ref={field} className={showPreview ? "has-reference-preview" : undefined}
      aria-label={label} rows={rows} value={text} placeholder={placeholder} maxLength={maxLength}
      readOnly={readOnly} aria-autocomplete={channelId || personalAgent ? "list" : undefined} aria-controls={showList ? id : undefined}
      aria-activedescendant={showList ? id + "-" + active : undefined}
      onFocus={(event) => updateCaret(event.currentTarget)} onSelect={(event) => updateCaret(event.currentTarget)}
      onChange={(event) => {
        const next = event.currentTarget.value;
        updateCaret(event.currentTarget);
        setDismissed(undefined);
        onChange(next, carryMessageReferences(text, next, references));
      }}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={(event) => {
        setComposing(false);
        updateCaret(event.currentTarget);
      }}
      onScroll={syncPreview}
      onKeyDown={handleKeys} />
    {showList && <div className="reference-options" ref={list} id={id} role="listbox"
      aria-label={token?.kind === "user" ? "Mentions" : "Channels to link"}>
      {groups.filter(({ options }) => options.length).map((group) => <div key={group.label} role="group" aria-label={group.label}>
        {token?.kind === "user" && <div className="reference-group-label" aria-hidden="true">{group.label}</div>}
        {group.options.map((choice) => {
          const index = options.indexOf(choice);
          return <div key={`${choice.kind}:${choice.id}`} id={id + "-" + index} role="option"
            aria-selected={index === active} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(choice)}>
            {choice.kind === "user" ? <Avatar name={choice.name} avatarId={choice.avatarId} />
              : choice.kind === "role" ? <ChatIcon name="people" />
              : choice.kind === "agent" ? <ChatIcon name="agent" />
              : choice.kind === "personal-agent" ? <ChatIcon name="sparkles" /> : <span aria-hidden="true">#</span>}
            <span className="reference-option-name">{choice.name}
              {choice.kind === "role" && <small>@{choice.handle} · {choice.memberCount} {choice.memberCount === 1 ? "member" : "members"}</small>}
              {choice.kind === "personal-agent" && <small>Only you</small>}
            </span>
          </div>;
        })}
      </div>)}
    </div>}
  </div>;
}
