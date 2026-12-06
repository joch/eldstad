import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChatIcon } from "./chat-icons";
import { normalizeSearchText } from "./search-destinations";
import { emptySearchFilters, searchDateOptions } from "./search-filters";
import type { SearchFilters } from "./search-filters";

export type SearchFilterChoice = { id: string; label: string };
export const searchFilterFields = [
  { key: "channelId", label: "Conversation", icon: "conversation", unavailable: "Unavailable conversation" },
  { key: "authorId", label: "Author", icon: "people", unavailable: "Selected author" },
  { key: "date", label: "Date", icon: "calendar", unavailable: "Selected date" },
] as const;
export type SearchFilterField = typeof searchFilterFields[number]["key"];

export function withSearchFilter(filters: SearchFilters, field: SearchFilterField, id: string): SearchFilters {
  if (field === "date") {
    const date = searchDateOptions.find((option) => option.id === id)?.id ?? "";
    return { ...filters, date };
  }
  return { ...filters, [field]: id };
}

export function SearchFilterOptions({ field, choices, value, onChoose, children }: {
  field: SearchFilterField;
  choices: readonly SearchFilterChoice[];
  value: string;
  onChoose: (id: string) => void;
  children?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const options = useRef<HTMLDivElement>(null);
  const optionsId = useId();
  const term = normalizeSearchText(query);
  const visibleChoices = choices.filter(({ label }) => normalizeSearchText(label).includes(term));
  const fieldLabel = searchFilterFields.find(({ key }) => key === field)?.label;
  const searchLabel = field === "channelId" ? "Find a conversation" : "Find an author";

  useLayoutEffect(() => {
    (options.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
      ?? options.current?.querySelector<HTMLButtonElement>("button"))?.focus();
  }, []);

  return <>
    {choices.length > 8 && <div className="search-choice-controls"><div className="search-input-row">
      <ChatIcon name="search" />
      <input type="search" aria-label={searchLabel} placeholder={searchLabel} aria-controls={optionsId}
        value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
    </div></div>}
    <div className="search-filter-options" id={optionsId} ref={options} role="group" aria-label={fieldLabel}>
      {visibleChoices.map(({ id, label }) =>
        <button type="button" key={id} className="search-filter-option" aria-pressed={id === value}
          onClick={() => onChoose(id)}>{label}{id === value && <ChatIcon name="check" />}</button>)}
      {!visibleChoices.length && <p className="search-status" role="status">No matching options.</p>}
      {children}
    </div>
  </>;
}

export function SearchFiltersPanel({ titleId, pending, channelChoices, authorChoices, resultCount, onChange, onBack, onApply }: {
  titleId: string;
  pending: SearchFilters;
  channelChoices: readonly SearchFilterChoice[];
  authorChoices: readonly SearchFilterChoice[];
  resultCount?: string;
  onChange: (filters: SearchFilters) => void;
  onBack: () => void;
  onApply: () => void;
}) {
  const [field, setField] = useState<SearchFilterField>();
  const focusField = useRef<SearchFilterField>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const choices = { channelId: channelChoices, authorId: authorChoices, date: searchDateOptions };
  const selectedField = searchFilterFields.find(({ key }) => key === field);

  useLayoutEffect(() => {
    if (field) return;
    const selector = `button[data-filter-field="${focusField.current ?? "channelId"}"]`;
    panel.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }, [field]);

  function backToFields() {
    focusField.current = field;
    setField(undefined);
  }

  return <div className="search-filters-panel" ref={panel} onKeyDown={(event) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    event.preventDefault();
    if (field) backToFields();
    else onBack();
  }}>
    <header className="search-header search-filter-header">
      <button type="button" className="icon-button" aria-label={field ? "Back to filters" : "Back to Search"}
        onClick={field ? backToFields : onBack}><ChatIcon name="chevronLeft" /></button>
      <h2 id={titleId}>{selectedField?.label ?? "Filters"}</h2>
      {!field && <button type="button" className="text-button search-filter-reset"
        onClick={() => onChange(emptySearchFilters)}>Reset</button>}
    </header>
    {field ? <SearchFilterOptions field={field} choices={choices[field]} value={pending[field]}
      onChoose={(id) => {
        onChange(withSearchFilter(pending, field, id));
        backToFields();
      }} /> : <>
      <div className="search-filter-fields">
        {searchFilterFields.map(({ key, label, icon }) =>
          <button type="button" key={key} data-filter-field={key} className="search-filter-field" onClick={() => setField(key)}>
            <ChatIcon name={icon} /><span>{label}</span>
            <span className="search-filter-value">{choices[key].find(({ id }) => id === pending[key])?.label ?? "Unavailable"}</span>
            <span className="search-filter-chevron"><ChatIcon name="chevronLeft" /></span>
          </button>)}
        <label className="search-filter-field search-filter-file">
          <ChatIcon name="file" /><span>Has file</span>
          <input type="checkbox" checked={pending.hasFile} onChange={(event) => onChange({ ...pending, hasFile: event.currentTarget.checked })} />
        </label>
      </div>
      <footer className="search-filter-footer">
        <button type="button" className="primary" onClick={onApply}>{resultCount ? `Show ${resultCount}` : "Show results"}</button>
      </footer>
    </>}
  </div>;
}
