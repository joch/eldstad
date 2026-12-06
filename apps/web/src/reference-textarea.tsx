import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { carryMessageReferences, messageReferenceLimit } from "@eldstad/protocol";
import type { ChatPerson, MessageReference, MessageReferenceChoices } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { ComposerFormatMenu, ComposerLinkDialog } from "./composer-format";
import { EmojiPickerDialog, type EmojiChoice } from "./emoji-picker-dialog";
import { emojiTokenAt, suggestEmoji, type EmojiOption } from "./emoji-shortcodes";
import { isCodeAtEnd } from "./message-code";
import { formatText, replaceDraftSelection, type MessageFormat, type TextSelection } from "./message-format";
import { useEmojiShortcodes } from "./use-emoji-shortcodes";

type Caret = TextSelection;
type DraftSelection = { selection: Caret; text: string };
type DraftEdit = ReturnType<typeof replaceDraftSelection>;
type UndoableEdit = { before: { text: string; references: MessageReference[] }; after: DraftEdit };
type ReferenceToken = { kind: "user" | "channel"; start: number; end: number; query: string };
type ReferenceOption = (ChatPerson & { kind: "user" | "channel" | "agent" })
  | (NonNullable<MessageReferenceChoices["roles"]>[number] & { kind: "role" })
  | { kind: "personal-agent"; id: "personal"; name: string };
type Option = ReferenceOption | EmojiOption;
type OptionGroup = { label: string; options: Option[] };
const MAX_DRAFT_LENGTH = 4000;
const EMPTY_REFERENCES: MessageReference[] = [];
const QUERY = /(^|[\s([{])(\*{0,3})([@#])([\p{L}\p{M}\p{N}_-]*)$/u;
const TOKEN_SUFFIX = /^[\p{L}\p{M}\p{N}_-]*/u;

function referenceTokenAt(text: string, caret: number): ReferenceToken | undefined {
  const before = text.slice(0, caret);
  const match = QUERY.exec(before);
  if (!match || isCodeAtEnd(before)) return;
  const [, boundary, emphasis, indicator, query] = match;
  const start = match.index + boundary.length + emphasis.length;
  const end = caret + (TOKEN_SUFFIX.exec(text.slice(caret))?.[0].length ?? 0);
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

function referenceOptionGroups(choices: MessageReferenceChoices | undefined, token: ReferenceToken, allowAgentMentions: boolean,
  personalName: string | undefined): OptionGroup[] {
  const term = token.query.toLocaleLowerCase();
  const matches = (name: string) => name.toLocaleLowerCase().includes(term);
  if (token.kind === "channel") return [{ label: "Channels", options: (choices?.channels ?? []).filter(({ name }) => matches(name))
    .slice(0, 8).map((channel) => ({ ...channel, kind: "channel" })) }];

  const personal = personalName && matches(personalName) ? personalName : undefined;
  const roles = (choices?.roles ?? []).filter(({ name, handle }) => matches(name) || matches(handle));
  const exactAgentName = ({ name }: ChatPerson) => name.toLocaleLowerCase() === term;
  const agents = allowAgentMentions ? (choices?.agents ?? []).filter(({ name }) => matches(name))
    .sort((left, right) => Number(exactAgentName(right)) - Number(exactAgentName(left))).slice(0, 3) : [];
  const people = (choices?.users ?? []).filter(({ name }) => matches(name));
  const available = 8 - agents.length - Number(Boolean(personal));
  const shownPeople = people.slice(0, available - Math.min(roles.length, 3));
  const groups: OptionGroup[] = [
    { label: "People", options: shownPeople.map((person) => ({ ...person, kind: "user" })) },
    { label: "Roles", options: roles.slice(0, available - shownPeople.length).map((role) => ({ ...role, kind: "role" })) },
  ];
  const agentGroup: OptionGroup = { label: "Agents", options: agents.map((agent) => ({ ...agent, kind: "agent" })) };
  if (agents.some(exactAgentName)) groups.unshift(agentGroup);
  else if (agents.length) groups.push(agentGroup);
  if (personal) {
    const option: OptionGroup = { label: "Your agent", options: [{ kind: "personal-agent", id: "personal", name: personal }] };
    if (personal.toLocaleLowerCase() === term) groups.unshift(option);
    else groups.push(option);
  }
  return groups;
}

export function ReferenceTextarea({ label, placeholder, text, references = EMPTY_REFERENCES, channelId, readOnly,
  onChange, onTextInput, onBlur, onSubmit, onSessionExpired, allowAgentMentions = false, personalAgent, focusAtEnd = false,
  enableFormatting = false, enableEmojiShortcodes = false, rows = 1, maxLength = MAX_DRAFT_LENGTH, leadingTools, describedBy }: {
  label: string;
  describedBy?: string;
  leadingTools?: ReactNode;
  placeholder?: string;
  text: string;
  references?: MessageReference[];
  channelId?: string;
  readOnly: boolean;
  onChange: (text: string, references: MessageReference[]) => void;
  onTextInput?: (text: string) => void;
  onBlur?: () => void;
  onSubmit?: () => void;
  onSessionExpired: () => void;
  allowAgentMentions?: boolean;
  personalAgent?: { name: string; onSelect: () => void };
  focusAtEnd?: boolean | object;
  enableFormatting?: boolean;
  enableEmojiShortcodes?: boolean;
  rows?: number;
  maxLength?: number;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const restoreCaret = useRef<Caret | undefined>(undefined);
  const pendingEdit = useRef<DraftEdit | undefined>(undefined);
  const editHistory = useRef<UndoableEdit[]>([]);
  const hasSelection = useRef(false);
  const id = useId();
  const [caret, setCaret] = useState<Caret>();
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [highlight, setHighlight] = useState<{ key: string; index: number }>();
  const [choices, setChoices] = useState<{ channelId: string; values?: MessageReferenceChoices }>();
  const [linkSelection, setLinkSelection] = useState<DraftSelection>();
  const [emojiSelection, setEmojiSelection] = useState<DraftSelection>();
  const hasReferenceRoom = references.length < messageReferenceLimit;
  const canSuggestReferences = Boolean(channelId && hasReferenceRoom || personalAgent);
  const shortcodes = useEmojiShortcodes(enableEmojiShortcodes && Boolean(caret) && !readOnly);
  const position = caret && !readOnly && !composing && caret.start === caret.end ? caret.start : undefined;
  const candidate = position === undefined ? undefined
    : (canSuggestReferences ? referenceTokenAt(text, position) : undefined)
      ?? (enableEmojiShortcodes ? emojiTokenAt(text, position) : undefined);
  const token = candidate && !references.some(({ start, end }) => start < candidate.end && end > candidate.start)
    ? candidate : undefined;
  const tokenKey = token && String(token.start) + ":" + token.kind + ":" + token.query;
  const opened = Boolean(tokenKey && tokenKey !== dismissed);
  const requestReferenceChoices = Boolean(opened && token?.kind !== "emoji" && channelId && hasReferenceRoom);
  const waitingForChoices = requestReferenceChoices && choices?.channelId !== channelId;
  let groups: OptionGroup[] = [];
  if (opened && token) {
    if (token.kind === "emoji") {
      if (shortcodes) groups = [{ label: "Emoji", options: suggestEmoji(shortcodes, token.query) }];
    } else {
      groups = referenceOptionGroups(hasReferenceRoom && choices?.channelId === channelId ? choices?.values : undefined,
        token, allowAgentMentions, personalAgent?.name);
    }
  }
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
    if (!requestReferenceChoices || !channelId) return;
    const controller = new AbortController();
    void api.messageReferenceChoices(channelId, controller.signal).then((values) => {
      if (!controller.signal.aborted) setChoices({ channelId, values });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setChoices({ channelId });
    });
    return () => controller.abort();
  }, [requestReferenceChoices, channelId, onSessionExpired]);

  useLayoutEffect(() => {
    const selection = restoreCaret.current;
    const element = field.current;
    if (!selection || !element) return;
    restoreCaret.current = undefined;
    element.focus({ preventScroll: true });
    element.setSelectionRange(selection.start, selection.end);
    updateCaret(element);
  }, [text, references]);

  useEffect(() => {
    const popup = list.current;
    const option = showList && popup?.querySelectorAll('[role="option"]').item(active);
    if (!popup || !option) return;
    const bounds = popup.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < bounds.top) popup.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) popup.scrollTop += row.bottom - bounds.bottom;
  }, [active, showList, tokenKey]);

  function updateCaret(element: HTMLTextAreaElement) {
    hasSelection.current = true;
    const { selectionStart: start, selectionEnd: end } = element;
    setCaret((previous) => previous?.start === start && previous.end === end ? previous : { start, end });
  }

  function choose(choice: Option) {
    if (!token) return;
    if (choice.kind === "personal-agent") {
      if (!personalAgent) return;
      const next = text.slice(0, token.start) + text.slice(token.end);
      onChange(next, carryMessageReferences(text, next, references));
      setDismissed(tokenKey);
      personalAgent.onSelect();
      return;
    }
    const replacement = choice.kind === "emoji" ? choice.glyph
      : choice.kind === "channel" ? `#${choice.name}` : `@${choice.kind === "role" ? choice.handle : choice.name}`;
    const suffix = text.slice(token.end);
    const space = /^[\s.,!?;:)\]}*]/u.test(suffix) ? "" : " ";
    const next = text.slice(0, token.start) + replacement + space + suffix;
    if (next.length > maxLength) return;
    const end = token.start + replacement.length;
    const offset = end + space.length;
    restoreCaret.current = { start: offset, end: offset };
    setDismissed(tokenKey);
    const kept = carryMessageReferences(text, next, references);
    if (choice.kind !== "emoji") {
      kept.push({ kind: choice.kind, id: choice.id, start: token.start, end });
      kept.sort((left, right) => left.start - right.start);
    }
    onChange(next, kept);
  }

  function applyEdit(result: DraftEdit) {
    const element = field.current;
    restoreCaret.current = result.selection;
    setDismissed(tokenKey);
    if (references.length || result.references.length) {
      editHistory.current = [{ before: { text, references }, after: result }, ...editHistory.current.slice(0, 15)];
    }
    element?.focus({ preventScroll: true });
    // Native insertion participates in undo on browsers that support it.
    if (element && document.activeElement === element && document.queryCommandSupported("insertText")) {
      pendingEdit.current = result;
      element.setSelectionRange(result.edit.start, result.edit.end);
      document.execCommand("insertText", false, result.edit.insertion);
      if (!pendingEdit.current) return;
      pendingEdit.current = undefined;
    }
    onChange(result.text, result.references);
  }

  function openEmojiPicker(trigger: HTMLButtonElement) {
    const input = field.current;
    if (!input || readOnly || composing) return;
    const selection = hasSelection.current ? { start: input.selectionStart, end: input.selectionEnd }
      : { start: text.length, end: text.length };
    trigger.focus({ preventScroll: true });
    setEmojiSelection({ selection, text });
  }

  function insertEmoji(choice: EmojiChoice) {
    setEmojiSelection(undefined);
    if (!emojiSelection || readOnly || composing || !("emoji" in choice)) return;
    // A synced draft can change while the picker is open. Keep the new text intact.
    const selection = text === emojiSelection.text ? emojiSelection.selection : { start: text.length, end: text.length };
    const result = replaceDraftSelection(text, selection, references, choice.emoji);
    if (result.text.length <= maxLength) applyEdit(result);
  }

  function formatSelection(format: MessageFormat) {
    const element = field.current;
    if (!element || readOnly || composing) return;
    const selection = { start: element.selectionStart, end: element.selectionEnd };
    if (format === "link") {
      setLinkSelection({ selection, text });
      setDismissed(tokenKey);
      return;
    }
    const result = formatText(text, selection, references, format);
    if (result && result.text.length <= maxLength) applyEdit(result);
    else element.focus();
  }

  function handleKeys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || composing) return;
    if (enableFormatting && !readOnly && (event.metaKey || event.ctrlKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      const format = event.shiftKey ? key === "k" && "link" : key === "b" ? "bold" : key === "i" && "italic";
      if (format) {
        event.preventDefault();
        event.stopPropagation();
        formatSelection(format);
        return;
      }
    }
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

  const textarea = <div className="reference-field" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setCaret(undefined);
  }}>
    {showPreview && <div className="reference-preview" ref={preview} aria-hidden="true">{previewText(text, references)}</div>}
    <textarea ref={field} className={showPreview ? "has-reference-preview" : undefined}
      aria-label={label} aria-describedby={describedBy} rows={rows} value={text} placeholder={placeholder} maxLength={maxLength}
      readOnly={readOnly} aria-autocomplete={channelId || personalAgent || enableEmojiShortcodes ? "list" : undefined}
      aria-controls={showList ? id : undefined}
      aria-activedescendant={showList ? id + "-" + active : undefined}
      onFocus={(event) => updateCaret(event.currentTarget)} onSelect={(event) => updateCaret(event.currentTarget)}
      onBlur={onBlur}
      onChange={(event) => {
        const next = event.currentTarget.value;
        const edit = pendingEdit.current;
        if (edit?.text === next) {
          pendingEdit.current = undefined;
          onChange(next, edit.references);
          return;
        }
        updateCaret(event.currentTarget);
        setDismissed(undefined);
        const inputType = (event.nativeEvent as InputEvent).inputType;
        const restored = inputType === "historyUndo" ? editHistory.current.find(({ before, after }) =>
          after.text === text && before.text === next)?.before.references
          : inputType === "historyRedo" ? editHistory.current.find(({ before, after }) =>
            before.text === text && after.text === next)?.after.references : undefined;
        onTextInput?.(next);
        onChange(next, restored ?? carryMessageReferences(text, next, references));
      }}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={(event) => {
        setComposing(false);
        updateCaret(event.currentTarget);
      }}
      onScroll={syncPreview}
      onKeyDown={handleKeys} />
    {showList && <div className="reference-options" ref={list} id={id} role="listbox"
      aria-label={token?.kind === "emoji" ? "Emoji suggestions" : token?.kind === "user" ? "Mentions" : "Channels to link"}>
      {groups.filter(({ options }) => options.length).map((group) => <div key={group.label} role="group" aria-label={group.label}>
        {token?.kind === "user" && <div className="reference-group-label" aria-hidden="true">{group.label}</div>}
        {group.options.map((choice) => {
          const index = options.indexOf(choice);
          return <div key={`${choice.kind}:${choice.id}`} id={id + "-" + index} role="option"
            aria-selected={index === active} onMouseDown={(event) => event.preventDefault()} onClick={() => choose(choice)}>
            {choice.kind === "user" ? <Avatar name={choice.name} avatarId={choice.avatarId} />
              : choice.kind === "role" ? <ChatIcon name="people" />
              : choice.kind === "agent" ? <ChatIcon name="agent" />
              : choice.kind === "personal-agent" ? <ChatIcon name="sparkles" />
              : <span aria-hidden="true">{choice.kind === "emoji" ? choice.glyph : "#"}</span>}
            <span className="reference-option-name">{choice.name}
              {choice.kind === "role" && <small>@{choice.handle} · {choice.memberCount} {choice.memberCount === 1 ? "member" : "members"}</small>}
              {choice.kind === "personal-agent" && <small>Only you</small>}
            </span>
          </div>;
        })}
      </div>)}
    </div>}
  </div>;

  return enableFormatting ? <div className="formatted-reference">
    {textarea}
    {leadingTools}
    <button type="button" className="composer-emoji-trigger" title="Insert emoji" aria-label="Insert emoji"
      aria-haspopup="dialog" aria-expanded={Boolean(emojiSelection)} disabled={readOnly || composing}
      onClick={(event) => openEmojiPicker(event.currentTarget)}><ChatIcon name="smile" /></button>
    <ComposerFormatMenu disabled={readOnly || composing} onFormat={formatSelection} />
    {emojiSelection && <EmojiPickerDialog title="Insert emoji" closeLabel="Close emoji picker"
      onClose={() => setEmojiSelection(undefined)} onSelect={insertEmoji} />}
    {linkSelection && <ComposerLinkDialog selected={linkSelection.text.slice(linkSelection.selection.start, linkSelection.selection.end)}
      onInsert={(label, href, closeDialog) => {
        if (readOnly || text !== linkSelection.text) return "The draft changed. Reopen this dialog to add the link.";
        const result = formatText(text, linkSelection.selection, references, "link", { label, href });
        if (!result || result.text.length > maxLength) return "This link doesn’t fit in the message.";
        closeDialog();
        setLinkSelection(undefined);
        applyEdit(result);
      }} onClose={() => {
        setLinkSelection(undefined);
        requestAnimationFrame(() => field.current?.focus());
      }} />}
  </div> : textarea;
}
