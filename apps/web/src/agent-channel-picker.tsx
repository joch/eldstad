import { useEffect, useId, useRef, useState } from "react";

export type AgentChannelOption = { id: string; label: string; detail?: string };

export function AgentChannelPicker({ options, value, onChange, pending, focusSearch = false, legend = "Channel access", limit, pageSize }: {
  options: AgentChannelOption[];
  value: string[];
  onChange: (channelIds: string[]) => void;
  pending: boolean;
  focusSearch?: boolean;
  legend?: string;
  limit?: number;
  pageSize?: number;
}) {
  const id = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(pageSize);
  const search = query.trim().toLowerCase().replace(/^#/, "");
  const matches = options.filter(({ label }) => label.toLowerCase().includes(search));
  const visible = matches.slice(0, visibleCount);
  const atLimit = limit !== undefined && value.length >= limit;

  useEffect(() => {
    if (focusSearch) searchField.current?.focus();
  }, [focusSearch]);

  function changeQuery(value: string) {
    setQuery(value);
    setVisibleCount(pageSize);
  }

  return <fieldset className="agent-channel-picker" disabled={pending}>
    <legend>{legend}</legend>
    <div className="agent-channel-search">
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
    </div>
    {matches.length ? <div className="agent-channel-options">
      {visible.map(({ id, label, detail }) => {
        const selected = value.includes(id);
        return <label key={id} className="agent-channel-option">
          <input type="checkbox" checked={selected} disabled={atLimit && !selected} onChange={(event) => {
            onChange(event.currentTarget.checked ? [...value, id] : value.filter((channelId) => channelId !== id));
          }} />
          <span>{label}</span>
          {detail && <small>{detail}</small>}
        </label>;
      })}
    </div> : <p className="input-hint" role="status">{search ? "No channels match your search." : "No channels available."}</p>}
    {pageSize !== undefined && visible.length < matches.length && <button type="button" className="text-button agent-channel-more"
      onClick={() => setVisibleCount(visible.length + pageSize)}>Show more channels</button>}
    <p className="input-hint" role="status">{atLimit ? `${value.length} channels selected (maximum)`
      : `${value.length} ${value.length === 1 ? "channel" : "channels"} selected`}</p>
  </fieldset>;
}
