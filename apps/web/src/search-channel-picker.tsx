import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { ChatIcon } from "./chat-icons";

export function OptionPicker<Id extends string>({
  label, options, value, onChange, disabled = false, descriptionId, stacked = false, hideLabel = false, floating = false,
  fallbackLabel = "Choose a channel",
}: {
  label: string;
  options: readonly { id: Id; label: string }[];
  value: Id;
  onChange: (id: Id, trigger: HTMLButtonElement) => void;
  disabled?: boolean;
  descriptionId?: string;
  stacked?: boolean;
  hideLabel?: boolean;
  floating?: boolean;
  fallbackLabel?: string;
}) {
  const id = useId();
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const selection = options.find((option) => option.id === value)?.label ?? fallbackLabel;

  useLayoutEffect(() => {
    const button = trigger.current;
    const menu = list.current;
    if (!open || !floating || !button || !menu) return;

    const viewport = window.visualViewport;
    const gap = 6;
    const margin = 8;
    const heightLimit = 220;
    function position() {
      if (!button || !menu) return;
      const anchor = button.getBoundingClientRect();
      const viewportTop = viewport?.offsetTop ?? 0;
      const above = anchor.top - viewportTop - margin - gap;
      const below = viewportTop + (viewport?.height ?? window.innerHeight) - anchor.bottom - margin - gap;
      menu.style.left = `${anchor.left}px`;
      menu.style.width = `${anchor.width}px`;
      const naturalHeight = menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
      const placeAbove = below < Math.min(naturalHeight, heightLimit) && above > below;
      menu.style.maxHeight = `${Math.max(0, Math.min(heightLimit, placeAbove ? above : below))}px`;
      menu.style.top = `${placeAbove ? anchor.top - gap - menu.offsetHeight : anchor.bottom + gap}px`;
    }

    function dismissOnScroll(event: Event) {
      if (event.target instanceof Node && menu?.contains(event.target)) return;
      const menuHadFocus = menu?.contains(document.activeElement);
      setOpen(false);
      if (menuHadFocus) button?.focus({ preventScroll: true });
    }

    position();
    const observer = new ResizeObserver(position);
    observer.observe(button);
    observer.observe(menu);
    window.addEventListener("scroll", dismissOnScroll, true);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", dismissOnScroll, true);
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
    };
  }, [open, floating]);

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
    trigger.current?.focus({ preventScroll: floating });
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
      <ul className={floating ? "search-scope-options search-scope-options-floating" : "search-scope-options"}
        id={id + "-options"} ref={list} role="listbox" aria-labelledby={id + "-label"}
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
