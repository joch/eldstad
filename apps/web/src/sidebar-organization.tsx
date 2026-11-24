import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { maxChannelGroupName, parseChannelGroups, setChannelGroup } from "./channel-groups";
import type { ChannelGroup, ChannelGroupUpdate } from "./channel-groups";
import { ChatIcon } from "./chat-icons";
import "./sidebar-organization.css";

export type ChannelGroupChoice = { key: string; name: string; detail?: string };

function readGroups(storageKey: string) {
  try { return parseChannelGroups(localStorage.getItem(storageKey)); } catch { return []; }
}

export function useChannelGroups(userId: string, workspaceId: string | undefined) {
  const storageKey = `eldstad.channel-groups:${JSON.stringify([userId, workspaceId])}`;
  const [saved, setSaved] = useState(() => ({ key: storageKey, groups: readGroups(storageKey) }));
  const fallback = useRef(saved);

  const updateGroups = useCallback<ChannelGroupUpdate>((update) => {
    let groups: ChannelGroup[];
    try {
      const previous = parseChannelGroups(localStorage.getItem(storageKey));
      groups = update(previous);
      localStorage.setItem(storageKey, JSON.stringify(groups));
    } catch {
      const previous = fallback.current.key === storageKey ? fallback.current.groups : [];
      groups = update(previous);
    }
    fallback.current = { key: storageKey, groups };
    setSaved(fallback.current);
  }, [storageKey]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== storageKey && event.key !== null) return;
      const groups = readGroups(storageKey);
      fallback.current = { key: storageKey, groups };
      setSaved(fallback.current);
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);

  return { groups: saved.key === storageKey ? saved.groups : readGroups(storageKey), updateGroups };
}

export function ChannelGroupRows({ groups, rows, selectedKey, onChange }: {
  groups: ChannelGroup[];
  rows: ReadonlyMap<string, ReactNode>;
  selectedKey?: string;
  onChange: ChannelGroupUpdate;
}) {
  const id = useId();
  return groups.map((group, index) => {
    const panelId = `${id}-${index}`;
    const current = group.collapsed && selectedKey !== undefined && group.channels.includes(selectedKey);
    const channelRows = group.channels.filter((key) => rows.has(key));
    return <div className="rail-channel-group" key={group.id}>
      <button type="button" aria-expanded={!group.collapsed} aria-controls={panelId}
        className="rail-channel-group-toggle" data-current={current || undefined}
        onClick={() => onChange((groups) => groups.map((entry) => entry.id === group.id ? { ...entry, collapsed: !entry.collapsed } : entry))}>
        <ChatIcon name="chevronDown" /><span className="channel-label" title={group.name}>{group.name}</span>
        {current && <span className="sr-only">Current channel in this group</span>}
      </button>
      <div className="rail-channel-group-rows" id={panelId} hidden={group.collapsed}>
        {!group.collapsed && (channelRows.length
          ? channelRows.map((key) => <Fragment key={key}>{rows.get(key)}</Fragment>) : <p>No channels</p>)}
      </div>
    </div>;
  });
}

export function DismissibleDirectMessage({ name, pending, onDismiss, children }: {
  name: string;
  pending?: boolean;
  onDismiss: () => void;
  children: ReactNode;
}) {
  return <div className="direct-message-row">
    {children}
    <button type="button" className="direct-message-dismiss" disabled={pending} aria-label={`Close direct message with ${name}`}
      title="Close direct message" onClick={onDismiss}><ChatIcon name="close" /></button>
  </div>;
}

export function ChannelGroupsDialog({ groups, choices, onChange, onClose }: {
  groups: ChannelGroup[];
  choices: ChannelGroupChoice[];
  onChange: ChannelGroupUpdate;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const newGroupField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [selectedId, setSelectedId] = useState<string | undefined>(groups[0]?.id);
  const [rename, setRename] = useState<{ id: string; name: string }>();
  const [notice, setNotice] = useState("");
  const group = groups.find(({ id }) => id === selectedId) ?? groups[0];
  const renameValue = rename?.id === group?.id ? rename?.name ?? "" : group?.name ?? "";
  const nameExists = (name: string, except?: string) => groups.some((entry) =>
    entry.id !== except && entry.name.toLowerCase() === name.trim().toLowerCase());
  const canCreate = Boolean(name.trim());

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function addGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canCreate) return;
    if (nameExists(name)) { setNotice("A group already has that name."); return; }
    const id = crypto.randomUUID();
    onChange((previous) => [...previous, { id, name: name.trim(), collapsed: false, channels: [] }]);
    setSelectedId(id);
    setRename(undefined);
    setNotice("");
    setName("");
    newGroupField.current?.focus();
  }

  function renameGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!group || !renameValue.trim()) return;
    if (nameExists(renameValue, group.id)) { setNotice("A group already has that name."); return; }
    onChange((previous) => previous.map((entry) => entry.id === group.id ? { ...entry, name: renameValue.trim() } : entry));
    setRename(undefined);
    setNotice("");
  }

  return <dialog ref={dialog} className="members-dialog channel-groups-dialog" aria-labelledby={`${id}-title`}
    onCancel={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => event.stopPropagation()}>
    <div className="members-dialog-content">
      <header className="members-dialog-header">
        <div><h2 id={`${id}-title`}>Organize channels</h2><p>Your groups are saved in this browser.</p></div>
        <button type="button" className="icon-button" aria-label="Close channel groups" onClick={onClose}>×</button>
      </header>
      <form className="members-form" onSubmit={addGroup}>
        <label htmlFor={`${id}-new`}>New group name</label>
        <div className="members-input-row">
          <input id={`${id}-new`} ref={newGroupField} type="text" value={name} required maxLength={maxChannelGroupName}
            autoFocus autoComplete="off" onChange={(event) => { setName(event.target.value); setNotice(""); }} />
          <button type="submit" className="primary" disabled={!canCreate}>Add group</button>
        </div>
      </form>
      {notice && <p className="form-error" role="alert">{notice}</p>}
      {group && <div className="channel-groups-management">
        <div role="group" aria-label="Choose a channel group" className="channel-groups-selector">
          {groups.map((entry) => <button key={entry.id} type="button" className="secondary" aria-pressed={entry.id === group.id}
            onClick={() => { setSelectedId(entry.id); setRename(undefined); setNotice(""); }}>{entry.name}</button>)}
        </div>
        <form className="members-form" onSubmit={renameGroup}>
          <label htmlFor={`${id}-rename`}>Group name</label>
          <div className="members-input-row">
            <input id={`${id}-rename`} type="text" value={renameValue} required maxLength={maxChannelGroupName} autoComplete="off"
              onChange={(event) => { setRename({ id: group.id, name: event.target.value }); setNotice(""); }} />
            <button type="submit" className="secondary" disabled={!renameValue.trim() || renameValue.trim() === group.name}>Rename</button>
          </div>
        </form>
        <fieldset className="channel-groups-choices">
          <legend>Channels in {group.name}</legend>
          {choices.length ? choices.map(({ key, name, detail }) => {
            const assigned = groups.find((entry) => entry.channels.includes(key));
            return <label className="channel-group-choice" key={key}>
              <input type="checkbox" checked={assigned?.id === group.id} onChange={(event) => {
                const next = event.target.checked ? group.id : undefined;
                onChange((entries) => setChannelGroup(entries, key, next));
              }} />
              <span>{name}{detail && <small>{detail}</small>}</span>
              {assigned && assigned.id !== group.id && <small className="channel-group-assigned">{assigned.name}</small>}
            </label>;
          }) : <p>No channels available.</p>}
        </fieldset>
        <button type="button" className="secondary channel-group-remove"
          onClick={() => {
            onChange((previous) => previous.filter((entry) => entry.id !== group.id));
            setSelectedId(undefined);
            setRename(undefined);
            setNotice("");
            newGroupField.current?.focus();
          }}>Remove group</button>
      </div>}
    </div>
  </dialog>;
}
