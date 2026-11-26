import { useId, useLayoutEffect, useRef, useState } from "react";
import { ChatIcon } from "./chat-icons";
import { normalizeSearchText } from "./search-destinations";
import { emptySearchFilters, searchDateOptions } from "./search-filters";
import type { SearchDate, SearchFilters } from "./search-filters";

export type SearchFilterChoice = { id: string; label: string };
type FilterField = "channelId" | "authorId" | "date";
const fields = [
  { key: "channelId", label: "In", icon: "conversation" },
  { key: "authorId", label: "From", icon: "people" },
  { key: "date", label: "Date", icon: "calendar" },
] as const;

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
  const [field, setField] = useState<FilterField>();
  const [query, setQuery] = useState("");
  const focusField = useRef<FilterField>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const optionsId = useId();
  const choices = { channelId: channelChoices, authorId: authorChoices, date: searchDateOptions };
  const selectedField = fields.find(({ key }) => key === field);

  useLayoutEffect(() => {
    const selector = field ? 'button[aria-pressed="true"]' : `button[data-filter-field="${focusField.current ?? "channelId"}"]`;
    (panel.current?.querySelector<HTMLElement>(selector)
      ?? panel.current?.querySelector<HTMLElement>("button"))?.focus({ preventScroll: !field });
  }, [field]);

  function backToFields() {
    focusField.current = field;
    setField(undefined);
    setQuery("");
  }

  function choose(id: string) {
    if (!field) return;
    if (field === "date") onChange({ ...pending, date: id as SearchDate });
    else onChange({ ...pending, [field]: id });
    backToFields();
  }

  const visibleOptions = field && choices[field].filter(({ label }) => normalizeSearchText(label).includes(normalizeSearchText(query)));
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
    {field ? <>
      {choices[field].length > 8 && <div className="search-choice-controls"><div className="search-input-row">
        <ChatIcon name="search" />
        <input type="search" aria-label={field === "channelId" ? "Find a conversation" : "Find an author"}
          placeholder={field === "channelId" ? "Find a conversation" : "Find an author"} aria-controls={optionsId}
          value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      </div></div>}
      <div className="search-filter-options" id={optionsId} aria-label={selectedField?.label}>
        {visibleOptions && visibleOptions.map(({ id, label }) =>
          <button type="button" key={id} className="search-filter-option" aria-pressed={id === pending[field]}
            onClick={() => choose(id)}>{label}{id === pending[field] && <ChatIcon name="check" />}</button>)}
        {visibleOptions && !visibleOptions.length && <p className="search-status">No matching options.</p>}
      </div>
    </> : <>
      <div className="search-filter-fields">
        {fields.map(({ key, label, icon }) =>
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
