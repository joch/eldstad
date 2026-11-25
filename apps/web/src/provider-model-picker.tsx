import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { AiProviderKind } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { ChatIcon } from "./chat-icons";

const maxSuggestions = 30;

function matchingModels(models: readonly string[], query: string): string[] {
  const term = query.trim().toLowerCase();
  if (!term) return models.slice(0, maxSuggestions);

  const prefixes: string[] = [];
  const otherMatches: string[] = [];
  for (const model of models) {
    const id = model.toLowerCase();
    if (id.startsWith(term)) prefixes.push(model);
    else if (otherMatches.length < maxSuggestions && id.includes(term)) otherMatches.push(model);
    if (prefixes.length === maxSuggestions) break;
  }
  return [...prefixes, ...otherMatches].slice(0, maxSuggestions);
}

export function ProviderModelPicker({ id, kind, configured, value, onChange, onSessionExpired, readOnly = false }: {
  id: string;
  kind: AiProviderKind;
  configured: boolean;
  value: string;
  onChange: (value: string) => void;
  onSessionExpired: () => void;
  readOnly?: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const request = useRef<AbortController>(null);
  const [catalog, setCatalog] = useState<string[]>();
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<number>();
  const canBrowse = configured && !readOnly;
  const expanded = canBrowse && open;
  const options = expanded && catalog ? matchingModels(catalog, query) : [];
  const listId = id + "-options";

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (expanded && active !== undefined) {
      list.current?.children.item(active)?.scrollIntoView({ block: "nearest" });
    }
  }, [expanded, active]);

  function showModels() {
    if (!canBrowse) return;
    setOpen(true);
    if (catalog || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setLoadFailed(false);
    api.aiProviderModels(kind, controller.signal).then(({ models }) => {
      if (!controller.signal.aborted) setCatalog(models);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setLoadFailed(true);
    }).finally(() => {
      request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    });
  }

  function dismiss() {
    setOpen(false);
    setActive(undefined);
  }

  function choose(model: string) {
    field.current?.focus();
    onChange(model);
    dismiss();
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !canBrowse) return;
    if (expanded && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!expanded) {
        setQuery("");
        showModels();
        return;
      }
      if (options.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => current === undefined ? (step > 0 ? 0 : options.length - 1)
        : (current + step + options.length) % options.length);
    } else if (event.key === "Enter" && active !== undefined && options[active] !== undefined) {
      event.preventDefault();
      choose(options[active]);
    }
  }

  const noOptions = options.length === 0
    ? loading ? "Loading models…" : loadFailed ? "Could not load models. Type a model ID or reopen to retry."
      : catalog?.length ? "No matching models. You can still use the ID you typed." : "No models available. Enter a model ID."
    : undefined;
  return <div className="provider-model-picker" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) dismiss();
  }}>
    <input id={id} ref={field} autoCapitalize="none" spellCheck={false} required maxLength={200} value={value}
      readOnly={readOnly} placeholder={canBrowse ? "Type or choose a model" : undefined}
      role={configured ? "combobox" : undefined} aria-expanded={configured ? expanded : undefined}
      aria-autocomplete={configured ? "list" : undefined} aria-controls={expanded ? listId : undefined}
      aria-activedescendant={expanded && active !== undefined && options[active] !== undefined ? `${listId}-${active}` : undefined}
      onFocus={() => { setQuery(""); showModels(); }} onChange={(event) => {
        const model = event.currentTarget.value;
        onChange(model);
        setQuery(model);
        setActive(undefined);
        if (!expanded) showModels();
      }} onKeyDown={navigate} />
    {configured && <button type="button" className="provider-model-toggle" tabIndex={-1} aria-label="Browse models"
      aria-expanded={expanded} aria-controls={expanded ? listId : undefined} disabled={!canBrowse}
      onMouseDown={(event) => event.preventDefault()} onClick={() => {
        if (expanded) dismiss();
        else {
          field.current?.focus();
          setQuery("");
          showModels();
        }
      }}>
      <ChatIcon name="chevronDown" />
    </button>}
    {expanded && <div className="search-scope-options provider-model-options">
      <ul id={listId} ref={list} role="listbox" aria-label="Provider models">
        {options.map((model, index) => <li id={`${listId}-${index}`} key={model} role="option"
          aria-selected={index === active} title={model} onMouseDown={(event) => event.preventDefault()}
          onClick={() => choose(model)}><span>{model}</span></li>)}
      </ul>
      {noOptions && <p role="status">{noOptions}</p>}
    </div>}
  </div>;
}
