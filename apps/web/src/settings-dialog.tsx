import { Fragment, useEffect, useId, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent, ReactNode } from "react";
import { ChatIcon } from "./chat-icons";

const narrowLayout = "(max-width: 680px)";
type SettingsDetail = { label: string; content: ReactNode };

export type SettingsSection<Id extends string> = {
  id: Id;
  label: string;
  icon: ComponentProps<typeof ChatIcon>["name"];
  group?: string;
  hideHeading?: boolean;
  panel: ReactNode;
};

type SectionSelection<Id extends string> = {
  sections: readonly SettingsSection<Id>[];
  active: Id;
  onSelect: (id: Id) => void;
  pending: boolean;
};

function SettingsTabs<Id extends string>({
  id, title, sections, active, onSelect, pending, horizontal,
}: SectionSelection<Id> & {
  id: string;
  title: string;
  horizontal?: boolean;
}) {
  const [focusedTab, setFocusedTab] = useState<Id>();

  function switchTab(event: KeyboardEvent<HTMLDivElement>) {
    if (pending || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const current = tabs.findIndex((tab) => tab === event.target);
    if (current < 0) return;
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
    // Keep the directory open while browsing its options with the keyboard.
    if (horizontal || !window.matchMedia(narrowLayout).matches) onSelect(section.id);
    else setFocusedTab(section.id);
    tabs[index]?.focus();
  }

  return <div className="settings-tabs" data-orientation={horizontal ? "horizontal" : "vertical"}
    role="tablist" aria-label={`${title} sections`} aria-orientation={horizontal ? "horizontal" : "vertical"}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTab(undefined); }}
    onKeyDown={switchTab}>
    {sections.map(({ id: key, label, icon, group }, index) => <div key={key} role="presentation" className="settings-tab-entry">
      {!horizontal && group && group !== sections[index - 1]?.group &&
        <span className="settings-tab-group" aria-hidden="true">{group}</span>}
      <button type="button" role="tab" id={`${id}-${key}-tab`}
        aria-label={group && !label.startsWith(`${group} `) ? `${group} ${label}` : undefined} aria-controls={`${id}-${key}-panel`}
        aria-selected={active === key} aria-disabled={pending || undefined} tabIndex={(focusedTab ?? active) === key ? 0 : -1}
        onClick={() => { if (!pending) { setFocusedTab(undefined); onSelect(key); } }}>
        {!horizontal && <ChatIcon name={icon} />}<span>{label}</span>
      </button>
    </div>)}
  </div>;
}

function SettingsPanels<Id extends string>({
  id, sections, active, detail, scoped = false,
}: Pick<SectionSelection<Id>, "sections" | "active"> & {
  id: string;
  detail?: SettingsDetail;
  scoped?: boolean;
}) {
  const showTabs = sections.length > 1;
  return sections.map(({ id: key, label, hideHeading, panel }) => {
    const selected = active === key;
    const showingDetail = selected && detail != null;
    const panelId = `${id}-${key}-panel`;
    const titleId = `${id}-${key}-title`;
    const showHeading = !hideHeading && (!scoped || !showTabs);
    const identity = { role: showTabs ? "tabpanel" : undefined,
      "aria-labelledby": showTabs ? `${id}-${key}-tab` : showHeading ? titleId : undefined,
      "aria-label": !showTabs && !showHeading ? label : undefined };
    return <Fragment key={key}>
      <section className="settings-panel" id={showingDetail ? undefined : panelId}
        hidden={!selected || showingDetail} {...identity} tabIndex={0}>
        <div className="settings-panel-content">
          {showHeading && <header className="settings-page-heading">
            <h3 id={titleId}>{label}</h3>
          </header>}
          {panel}
        </div>
      </section>
      {showingDetail && <section className="settings-panel" id={panelId} role={identity.role}
        aria-label={detail.label} tabIndex={0}>{detail.content}</section>}
    </Fragment>;
  });
}

export function SettingsSectionView<Id extends string>(
  { title, ...selection }: SectionSelection<Id> & { title: string },
) {
  const id = useId();
  return <div className="settings-section-view">
    {selection.sections.length > 1 && <SettingsTabs id={id} title={title} {...selection} horizontal />}
    <SettingsPanels id={id} sections={selection.sections} active={selection.active} scoped />
  </div>;
}

export function SettingsDialog<Id extends string>({
  title, subtitle, closeLabel, onClose, detail, wide, startInDirectory = false, ...selection
}: SectionSelection<Id> & {
  title: string;
  subtitle?: string;
  closeLabel: string;
  onClose: () => void;
  detail?: SettingsDetail;
  wide?: boolean;
  startInDirectory?: boolean;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const directory = useRef<HTMLDivElement>(null);
  const [directoryOpen, setDirectoryOpen] = useState(startInDirectory);
  const { sections, active, onSelect, pending } = selection;
  const showTabs = sections.length > 1;
  const showingDirectory = showTabs && directoryOpen && detail == null;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    if (startInDirectory && window.matchMedia(narrowLayout).matches) {
      directory.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    }
    return () => element?.close();
  }, [startInDirectory]);

  function select(next: Id) {
    onSelect(next);
    if (!directoryOpen) return;
    setDirectoryOpen(false);
    if (window.matchMedia(narrowLayout).matches) {
      requestAnimationFrame(() => document.getElementById(`${id}-${next}-panel`)?.focus());
    }
  }

  function openDirectory() {
    setDirectoryOpen(true);
    requestAnimationFrame(() => directory.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
  }

  return <dialog className="members-dialog settings-dialog" aria-labelledby={`${id}-title`} ref={dialog} data-wide={wide || undefined}
    onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="settings-layout" data-tabs={showTabs || undefined}
      data-directory={showingDirectory || undefined} data-detail={detail != null || undefined}>
      <header className="settings-header">
        <span className="brand-mark settings-brand" aria-hidden="true" />
        <div className="settings-dialog-heading">
          <h2 id={`${id}-title`}>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button type="button" className="icon-button" aria-label={closeLabel} autoFocus disabled={pending} onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      {showTabs && <div className="settings-directory" ref={directory}>
        <SettingsTabs id={id} title={title} {...selection} onSelect={select} />
      </div>}
      {showTabs && detail == null && <button type="button" className="text-button settings-back"
        disabled={pending} onClick={openDirectory}><ChatIcon name="chevronDown" />All settings</button>}
      <SettingsPanels id={id} sections={sections} active={active} detail={detail} />
    </div>
  </dialog>;
}
