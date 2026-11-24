import { useEffect, useId, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent, ReactNode } from "react";
import { ChatIcon } from "./chat-icons";

const narrowLayout = "(max-width: 680px)";

export type SettingsSection<Id extends string> = {
  id: Id;
  label: string;
  icon: ComponentProps<typeof ChatIcon>["name"];
  panel: ReactNode;
};

export function SettingsDialog<Id extends string>({
  title, subtitle, closeLabel, sections, active, onSelect, pending, onClose, footer,
}: {
  title: string;
  subtitle?: string;
  closeLabel: string;
  sections: readonly SettingsSection<Id>[];
  active: Id;
  onSelect: (id: Id) => void;
  pending: boolean;
  onClose: () => void;
  footer?: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [horizontal, setHorizontal] = useState(() => window.matchMedia(narrowLayout).matches);
  const showTabs = sections.length > 1;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const query = window.matchMedia(narrowLayout);
    const sync = () => setHorizontal(query.matches);
    query.addEventListener("change", sync);
    sync();
    return () => query.removeEventListener("change", sync);
  }, []);

  function switchTab(event: KeyboardEvent<HTMLDivElement>) {
    if (pending || event.altKey || event.ctrlKey || event.metaKey) return;
    const current = sections.findIndex(({ id }) => id === active);
    const previous = horizontal ? "ArrowLeft" : "ArrowUp";
    const next = horizontal ? "ArrowRight" : "ArrowDown";
    let index: number;
    switch (event.key) {
      case "Home": index = 0; break;
      case "End": index = sections.length - 1; break;
      case previous: index = (current - 1 + sections.length) % sections.length; break;
      case next: index = (current + 1) % sections.length; break;
      default: return;
    }
    const section = sections[index];
    if (!section) return;
    event.preventDefault();
    onSelect(section.id);
    event.currentTarget.querySelectorAll("button")[index]?.focus();
  }

  return (
    <dialog className="members-dialog settings-dialog" aria-labelledby={`${id}-title`} ref={dialog}
      onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
      onKeyDown={(event) => event.stopPropagation()}>
      <div className="settings-layout" data-tabs={showTabs || undefined}>
        <header className="settings-header">
          <div>
            <h2 id={`${id}-title`}>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button type="button" className="icon-button" aria-label={closeLabel} autoFocus disabled={pending} onClick={onClose}>
            <ChatIcon name="close" />
          </button>
        </header>
        {showTabs && <div className="settings-tabs" role="tablist" aria-label={`${title} sections`}
          aria-orientation={horizontal ? "horizontal" : "vertical"} onKeyDown={switchTab}>
          {sections.map(({ id: key, label, icon }) => <button type="button" role="tab" id={`${id}-${key}-tab`} key={key}
            aria-selected={active === key} aria-controls={`${id}-${key}-panel`} aria-disabled={pending || undefined}
            tabIndex={active === key ? 0 : -1} onClick={() => { if (!pending) onSelect(key); }}>
            <ChatIcon name={icon} />{label}
          </button>)}
        </div>}
        {sections.map(({ id: key, label, panel }) => <section className="settings-panel" id={`${id}-${key}-panel`} key={key}
          hidden={active !== key} role={showTabs ? "tabpanel" : undefined}
          aria-labelledby={showTabs ? `${id}-${key}-tab` : `${id}-${key}-title`} tabIndex={0}>
          {!showTabs && <h3 className="settings-section-title" id={`${id}-${key}-title`}>{label}</h3>}
          {panel}
        </section>)}
        {footer && <footer className="settings-footer">{footer}</footer>}
      </div>
    </dialog>
  );
}
