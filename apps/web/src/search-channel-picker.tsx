import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { ChatChannel } from "@eldstad/protocol";
import { ChatIcon } from "./chat-icons";

export function SearchChannelPicker({ channels, channelId, onChange }: {
  channels: ChatChannel[];
  channelId: string;
  onChange: (channelId: string) => void;
}) {
  const id = useId();
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const includesDirectMessages = channels.some(({ direct }) => direct);
  const all = includesDirectMessages ? "All local conversations" : "All local channels";
  const options = [{ id: "", label: all }, ...channels.map(({ id, name, direct }) => ({ id, label: direct ? name : "#" + name }))];
  const label = options.find((option) => option.id === channelId)?.label ?? all;

  useLayoutEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: false });
  }, [open, channelId]);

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

  function choose(id: string) {
    close();
    if (id !== channelId) onChange(id);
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

  return <div className="search-scope" ref={picker} onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={(event) => {
    if (open && event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <span id={id + "-label"}>{includesDirectMessages ? "Conversation" : "Channel"}</span>
    <div className="search-scope-picker">
      <button className="search-scope-trigger" ref={trigger} type="button" aria-haspopup="listbox" aria-expanded={open}
        aria-controls={id + "-options"} aria-labelledby={`${id}-label ${id}-value`}
        onClick={() => setOpen((previous) => !previous)} onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (open) list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
            else setOpen(true);
          }
        }}>
        <span id={id + "-value"}>{label}</span>
        <ChatIcon name="chevronDown" />
      </button>
      <ul className="search-scope-options" id={id + "-options"} ref={list} role="listbox" aria-labelledby={id + "-label"}
        hidden={!open} onKeyDown={navigate}>
        {options.map((option) => <li key={option.id} role="option" tabIndex={-1} aria-selected={option.id === channelId}
          onClick={() => choose(option.id)}>
          <span>{option.label}</span>
          {option.id === channelId && <ChatIcon name="check" />}
        </li>)}
      </ul>
    </div>
  </div>;
}
