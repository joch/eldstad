import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode, Ref } from "react";
import type { WorkspaceChannelGroup } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { maxChannelGroupName, parseCollapsedChannelGroupIds, visibleGroupChannelKeys } from "./channel-groups";
import { ChatIcon } from "./chat-icons";
import "./sidebar-organization.css";

export type ChannelGroupChoice = { key: string; name: string; detail?: string };
type GroupChannelRow = { content: ReactNode; unread?: boolean };

function readCollapsedGroups(key: string | undefined) {
  try { return parseCollapsedChannelGroupIds(key ? localStorage.getItem(key) : null); } catch { return new Set<string>(); }
}

export function useCollapsedChannelGroups(userId: string, workspaceId: string | undefined) {
  const key = workspaceId ? `eldstad.collapsed-channel-groups:${JSON.stringify([userId, workspaceId])}` : undefined;
  const [saved, setSaved] = useState(() => ({ key, ids: readCollapsedGroups(key) }));
  const latest = useRef<{ key: typeof key; ids: Set<string>; memoryOnly?: boolean }>(saved);

  const toggleGroup = useCallback((id: string) => {
    if (!key) return;
    const ids = latest.current.key === key && latest.current.memoryOnly
      ? new Set(latest.current.ids) : readCollapsedGroups(key);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    let memoryOnly = false;
    try {
      localStorage.setItem(key, JSON.stringify([...ids]));
    } catch {
      memoryOnly = true;
    }
    latest.current = { key, ids, memoryOnly };
    setSaved(latest.current);
  }, [key]);

  useEffect(() => {
    if (!key) return;
    function sync(event: StorageEvent) {
      if (event.key !== key && event.key !== null) return;
      latest.current = { key, ids: readCollapsedGroups(key) };
      setSaved(latest.current);
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);

  return { collapsedGroups: saved.key === key ? saved.ids : readCollapsedGroups(key), toggleGroup };
}

function ChannelGroup({ group, rows, collapsed, selectedKey, currentRef, onToggle }: {
  group: WorkspaceChannelGroup;
  rows: ReadonlyMap<string, GroupChannelRow>;
  collapsed: boolean;
  selectedKey?: string;
  currentRef?: Ref<HTMLButtonElement>;
  onToggle: (id: string) => void;
}) {
  const panelId = useId();
  const visible = visibleGroupChannelKeys(group.channels, rows, collapsed);
  const hidesCurrent = collapsed && selectedKey !== undefined && group.channels.includes(selectedKey)
    && rows.has(selectedKey) && !visible.includes(selectedKey);
  const visibleRows = visible.map((key) => <Fragment key={key}>{rows.get(key)?.content}</Fragment>);
  return <div className="rail-channel-group">
    <button type="button" aria-expanded={!collapsed} aria-controls={panelId} ref={hidesCurrent ? currentRef : undefined}
      className="rail-channel-group-toggle" data-current={hidesCurrent || undefined} onClick={() => onToggle(group.id)}>
      <ChatIcon name="chevronDown" /><span className="channel-label" title={group.name}>{group.name}</span>
      {hidesCurrent && <span className="sr-only">Current channel in this group</span>}
    </button>
    <div className="rail-channel-group-rows" id={panelId} hidden={collapsed}>
      {!collapsed && (visible.length ? visibleRows : <p>No channels</p>)}
    </div>
    {collapsed && visible.length > 0 && <div className="rail-channel-group-rows">{visibleRows}</div>}
  </div>;
}

export function ChannelGroupRows({ groups, rows, collapsedGroups, selectedKey, currentRef, onToggle }: {
  groups: WorkspaceChannelGroup[];
  rows: ReadonlyMap<string, GroupChannelRow>;
  collapsedGroups: ReadonlySet<string>;
  selectedKey?: string;
  currentRef?: Ref<HTMLButtonElement>;
  onToggle: (id: string) => void;
}) {
  return groups.map((group) => <ChannelGroup key={group.id} group={group} rows={rows} collapsed={collapsedGroups.has(group.id)}
    selectedKey={selectedKey} currentRef={currentRef} onToggle={onToggle} />);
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

export function ChannelGroupsDialog({ groups, choices, canCreate, refreshFailed, onRefresh, onSessionExpired, onClose }: {
  groups: WorkspaceChannelGroup[];
  choices: ChannelGroupChoice[];
  canCreate: boolean;
  refreshFailed: boolean;
  onRefresh: () => Promise<boolean>;
  onSessionExpired: () => void;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController>(null);
  const inFlight = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const newGroupField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const [rename, setRename] = useState<{ id: string; name: string }>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"saving" | "refreshing">();
  const group = groups.find(({ id }) => id === selectedId) ?? groups.find(({ canManage }) => canManage) ?? groups[0];
  const renameValue = rename?.id === group?.id ? rename?.name ?? "" : group?.name ?? "";
  const visibleChoices = group?.canManage ? choices : choices.filter(({ key }) => group?.channels.includes(key));

  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    lifetime.current = controller;
    element?.showModal();
    return () => {
      controller.abort();
      element?.close();
    };
  }, []);

  async function run(mutation?: (signal: AbortSignal) => Promise<void>, fallback = "Could not save the channel group. Try again.") {
    const signal = lifetime.current?.signal;
    if (!signal || inFlight.current) return;
    inFlight.current = true;
    setError("");
    setPending(mutation ? "saving" : "refreshing");
    try {
      try {
        await mutation?.(signal);
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onSessionExpired();
          return;
        }
        setError(messageForError(cause, fallback));
      }
      if (!signal.aborted) {
        setPending("refreshing");
        await onRefresh();
      }
    } finally {
      inFlight.current = false;
      if (!signal.aborted) setPending(undefined);
    }
  }

  function addGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const groupName = name.trim();
    if (!canCreate || !groupName) return;
    void run(async (signal) => {
      const { group } = await api.createChannelGroup(groupName, signal);
      if (signal.aborted) return;
      setSelectedId(group.id);
      setRename(undefined);
      setName("");
      newGroupField.current?.focus();
    }, "Could not add the channel group. Try again.");
  }

  function renameGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const groupName = renameValue.trim();
    if (!group?.canManage || !groupName || groupName === group.name) return;
    void run(async (signal) => {
      await api.renameChannelGroup(group.id, groupName, signal);
      if (!signal.aborted) setRename(undefined);
    });
  }

  function removeGroup() {
    if (!group?.canManage) return;
    void run(async (signal) => {
      await api.removeChannelGroup(group.id, signal);
      if (signal.aborted) return;
      setSelectedId(undefined);
      setRename(undefined);
      (newGroupField.current ?? closeButton.current)?.focus();
    }, "Could not remove the channel group. Try again.");
  }

  return <dialog ref={dialog} className="members-dialog channel-groups-dialog" aria-labelledby={`${id}-title`}
    onCancel={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => event.stopPropagation()}>
    <div className="members-dialog-content">
      <header className="members-dialog-header">
        <div><h2 id={`${id}-title`}>Organize channels</h2><p>Everyone in the workspace sees these groups.</p></div>
        <button type="button" className="icon-button" ref={closeButton} aria-label="Close channel groups" onClick={onClose}>×</button>
      </header>
      {canCreate && <form className="members-form" onSubmit={addGroup}>
        <label htmlFor={`${id}-new`}>New group name</label>
        <div className="members-input-row">
          <input id={`${id}-new`} ref={newGroupField} type="text" value={name} required maxLength={maxChannelGroupName}
            autoFocus autoComplete="off" readOnly={Boolean(pending)} onChange={(event) => { setName(event.target.value); setError(""); }} />
          <button type="submit" className="primary" disabled={Boolean(pending) || !name.trim()}>Add group</button>
        </div>
      </form>}
      {pending && <p className="input-hint" role="status">{pending === "saving" ? "Saving changes…" : "Refreshing channel groups…"}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {refreshFailed && !pending && <div className="channel-groups-refresh">
        <p className="form-error" role="alert">Could not refresh channel groups.</p>
        <button type="button" className="secondary" onClick={() => void run()}>Retry refresh</button>
      </div>}
      {group && <div className="channel-groups-management">
        <div role="group" aria-label="Choose a channel group" className="channel-groups-selector">
          {groups.map((entry) => <button key={entry.id} type="button" className="secondary" aria-pressed={entry.id === group.id}
            disabled={Boolean(pending)} onClick={() => { setSelectedId(entry.id); setRename(undefined); setError(""); }}>{entry.name}</button>)}
        </div>
        {group.canManage && <form className="members-form" onSubmit={renameGroup}>
          <label htmlFor={`${id}-rename`}>Group name</label>
          <div className="members-input-row">
            <input id={`${id}-rename`} type="text" value={renameValue} required maxLength={maxChannelGroupName} autoComplete="off"
              readOnly={Boolean(pending)} onChange={(event) => { setRename({ id: group.id, name: event.target.value }); setError(""); }} />
            <button type="submit" className="secondary" disabled={Boolean(pending) || !renameValue.trim() || renameValue.trim() === group.name}>Rename</button>
          </div>
        </form>}
        <fieldset className="channel-groups-choices" disabled={Boolean(pending) || !group.canManage}>
          <legend>Channels in {group.name}</legend>
          {visibleChoices.length ? visibleChoices.map(({ key, name, detail }) => {
            const assigned = groups.find((entry) => entry.channels.includes(key));
            return <label className="channel-group-choice" key={key}>
              <input type="checkbox" checked={assigned?.id === group.id} disabled={Boolean(assigned && !assigned.canManage)}
                onChange={(event) => {
                  const include = event.target.checked;
                  void run((signal) => api.setChannelGroupAssignment(group.id, key, include, signal),
                    "Could not update the channel’s group. Try again.");
                }} />
              <span>{name}{detail && <small>{detail}</small>}</span>
              {assigned && assigned.id !== group.id && <small className="channel-group-assigned">{assigned.name}</small>}
            </label>;
          }) : <p>No channels available.</p>}
        </fieldset>
        {group.canManage && <button type="button" className="secondary channel-group-remove"
          disabled={Boolean(pending)} onClick={removeGroup}>Remove group</button>}
      </div>}
    </div>
  </dialog>;
}
