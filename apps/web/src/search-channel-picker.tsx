import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { ChatChannel } from "@eldstad/protocol";
import { ChatIcon } from "./chat-icons";

export function SearchChannelPicker({ channels, channelId, onChange }: {
  channels: ChatChannel[];
  channelId: string;
  onChange: (channelId: string) => void;
}) {
  const all = channels.some(({ direct }) => direct) ? "All local conversations" : "All local channels";
  return <OptionPicker label="Messages in" value={channelId} onChange={onChange} options={[
    { id: "", label: all }, ...channels.map(({ id, name, direct }) => ({ id, label: direct ? name : "#" + name })),
  ]} />;
}

export function OptionPicker<Id extends string>({
  label, options, value, onChange, disabled = false, descriptionId, stacked = false, hideLabel = false,
}: {
  label: string;
  options: readonly { id: Id; label: string }[];
  value: Id;
  onChange: (id: Id, trigger: HTMLButtonElement) => void;
  disabled?: boolean;
  descriptionId?: string;
  stacked?: boolean;
  hideLabel?: boolean;
}) {
  const id = useId();
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const selection = options.find((option) => option.id === value)?.label ?? "Choose a channel";

  useLayoutEffect(() => {
    if (open) (list.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?? list.current?.querySelector<HTMLElement>('[role="option"]'))?.focus({ preventScroll: false });
  }, [open, value]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function choose(id: Id) {
    close();
    if (id !== value && trigger.current) onChange(id, trigger.current);
  }

  function navigate(event: KeyboardEvent<HTMLUListElement>) {
    const entries = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
    const current = entries.findIndex((entry) => entry === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = Math.min(current + 1, entries.length - 1); break;
      case "ArrowUp": next = Math.max(current - 1, 0); break;
      case "Home": next = 0; break;
      case "End": next = entries.length - 1; break;
      case "Enter":
      case " ":
        if (current !== -1) {
          event.preventDefault();
          choose(options[current].id);
        }
        return;
      default: return;
    }
    event.preventDefault();
    entries[next]?.focus();
  }

  return <div className={stacked ? "search-scope settings-picker" : "search-scope"} ref={picker} onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={(event) => {
    if (open && event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <span id={id + "-label"} className={hideLabel ? "sr-only" : undefined}>{label}</span>
    <div className="search-scope-picker">
      <button className="search-scope-trigger" ref={trigger} type="button" aria-haspopup="listbox" aria-expanded={open}
        aria-controls={id + "-options"} aria-labelledby={`${id}-label ${id}-value`} aria-describedby={descriptionId}
        disabled={disabled || !options.length}
        onClick={() => setOpen((previous) => !previous)} onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (open) list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
            else setOpen(true);
          }
        }}>
        <span id={id + "-value"}>{selection}</span>
        <ChatIcon name="chevronDown" />
      </button>
      <ul className="search-scope-options" id={id + "-options"} ref={list} role="listbox" aria-labelledby={id + "-label"}
        hidden={!open} onKeyDown={navigate}>
        {options.map((option) => <li key={option.id} role="option" tabIndex={-1} aria-selected={option.id === value}
          onClick={() => choose(option.id)}>
          <span>{option.label}</span>
          {option.id === value && <ChatIcon name="check" />}
        </li>)}
      </ul>
    </div>
  </div>;
}
