import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

export type AgentChannelOption = { id: string; label: string; detail?: string };

export function AgentChannelPicker({ options, value, onChange, pending, focusSearch = false, legend = "Channel access", limit, selectedDetails }: {
  options: AgentChannelOption[];
  value: string[];
  onChange: (channelIds: string[]) => void;
  pending: boolean;
  focusSearch?: boolean;
  legend?: string;
  limit?: number;
  selectedDetails?: (option: AgentChannelOption) => ReactNode;
}) {
  const id = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase().replace(/^#/, "");
  const matches = options.filter(({ label }) => label.toLowerCase().includes(search));
  const atLimit = limit !== undefined && value.length >= limit;

  useEffect(() => {
    if (focusSearch) searchField.current?.focus();
  }, [focusSearch]);

  return <fieldset className="agent-channel-picker" disabled={pending}>
    <legend>{legend}</legend>
    <div className="agent-channel-search">
      <label htmlFor={id} className="sr-only">Search channels</label>
      <input id={id} ref={searchField} autoComplete="off" type="search" placeholder="Search channels"
        value={query} onChange={(event) => setQuery(event.currentTarget.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") event.preventDefault();
          if (event.key === "Escape" && query) {
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }
        }} />
    </div>
    {matches.length ? <div className="agent-channel-options">
      {matches.map((option) => {
        const { id, label, detail } = option;
        const selected = value.includes(id);
        const assignment = <label key={id} className="agent-channel-option">
          <input type="checkbox" checked={selected} disabled={atLimit && !selected} onChange={(event) => {
            onChange(event.currentTarget.checked ? [...value, id] : value.filter((channelId) => channelId !== id));
          }} />
          <span>{label}</span>
          {detail && <small>{detail}</small>}
        </label>;
        return selectedDetails ? <div className="agent-channel-entry" key={id}>
          {assignment}
          {selected && selectedDetails(option)}
        </div> : assignment;
      })}
    </div> : <p className="input-hint" role="status">{search ? "No channels match your search." : "No channels available."}</p>}
    <p className="input-hint" role="status">{atLimit ? `${value.length} channels selected (maximum)`
      : `${value.length} ${value.length === 1 ? "channel" : "channels"} selected`}</p>
  </fieldset>;
}
