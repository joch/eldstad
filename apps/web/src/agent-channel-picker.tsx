import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

export type AgentChannelOption = { id: string; label: string; detail?: string };

export function AgentChannelPicker({ options, value, onChange, pending, focusSearch = false, legend = "Channel access",
  limit, pageSize, selectedOnly = false, toolbar, selectedDetails }: {
  options: AgentChannelOption[];
  value: string[];
  onChange: (channelIds: string[]) => void;
  pending: boolean;
  focusSearch?: boolean;
  legend?: string;
  limit?: number;
  pageSize?: number;
  selectedOnly?: boolean;
  toolbar?: ReactNode;
  selectedDetails?: (option: AgentChannelOption) => ReactNode;
}) {
  const id = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [shownPages, setShownPages] = useState(1);
  const search = query.trim().toLowerCase().replace(/^#/, "");
  const assigned = new Set(value);
  const matches = options.filter(({ id, label }) => selectedOnly ? assigned.has(id) : label.toLowerCase().includes(search));
  const visible = pageSize === undefined ? matches
    : matches.filter(({ id }, index) => index < pageSize * shownPages || assigned.has(id));
  const atLimit = limit !== undefined && value.length >= limit;

  useEffect(() => {
    if (focusSearch) searchField.current?.focus();
  }, [focusSearch]);

  function changeQuery(value: string) {
    setQuery(value);
    setShownPages(1);
  }

  return <fieldset className="agent-channel-picker" disabled={pending}>
    <legend>{legend}</legend>
    {toolbar}
    {!selectedOnly && <div className="agent-channel-search">
      <label htmlFor={id} className="sr-only">Search channels</label>
      <input id={id} ref={searchField} autoComplete="off" type="search" placeholder="Search channels"
        value={query} onChange={(event) => changeQuery(event.currentTarget.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") event.preventDefault();
          if (event.key === "Escape" && query) {
            event.preventDefault();
            event.stopPropagation();
            changeQuery("");
          }
        }} />
    </div>}
    {matches.length ? <div className="agent-channel-options">
      {visible.map((option) => {
        const { id, label, detail } = option;
        const selected = assigned.has(id);
        const canConfigure = selected && selectedDetails;
        const assignment = <label key={id} className={canConfigure ? "agent-channel-assignment-toggle" : "agent-channel-option"}>
          <input type="checkbox" checked={selected} disabled={atLimit && !selected} onChange={(event) => {
            onChange(event.currentTarget.checked ? [...value, id] : value.filter((channelId) => channelId !== id));
          }} />
          <span className={canConfigure ? "sr-only" : undefined}>{label}</span>
          {detail && !canConfigure && <small>{detail}</small>}
        </label>;
        return selectedDetails ? <div className="agent-channel-entry" key={id}>
          {assignment}
          {canConfigure && canConfigure(option)}
        </div> : assignment;
      })}
    </div> : <p className="input-hint" role="status">{selectedOnly ? "No channels selected."
      : search ? "No channels match your search." : "No channels available."}</p>}
    {pageSize !== undefined && visible.length < matches.length && <button type="button" className="text-button agent-channel-more"
      onClick={() => setShownPages((pages) => pages + 1)}>Show more channels</button>}
    <p className="input-hint" role="status">{atLimit ? `${value.length} channels selected (maximum)`
      : `${value.length} ${value.length === 1 ? "channel" : "channels"} selected`}</p>
  </fieldset>;
}
