import { useEffect, useId, useRef, useState } from "react";

export type AgentChannelOption = { id: string; label: string; detail?: string };

export function AgentChannelPicker({ options, value, onChange, pending, focusSearch = false, legend = "Channel access", limit }: {
  options: AgentChannelOption[];
  value: string[];
  onChange: (channelIds: string[]) => void;
  pending: boolean;
  focusSearch?: boolean;
  legend?: string;
  limit?: number;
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
      {matches.map(({ id, label, detail }) => <label key={id} className="agent-channel-option">
        <input type="checkbox" checked={value.includes(id)} disabled={atLimit && !value.includes(id)} onChange={(event) => {
          onChange(event.currentTarget.checked ? [...value, id] : value.filter((selected) => selected !== id));
        }} />
        <span>{label}</span>
        {detail && <small>{detail}</small>}
      </label>)}
    </div> : <p className="input-hint" role="status">{search ? "No channels match your search." : "No channels available."}</p>}
    <p className="input-hint" role="status">{atLimit ? `${value.length} channels selected (maximum)`
      : `${value.length} ${value.length === 1 ? "channel" : "channels"} selected`}</p>
  </fieldset>;
}
