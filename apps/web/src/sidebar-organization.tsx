import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import type { WorkspaceChannelGroup } from "@eldstad/protocol";
import { parseCollapsedChannelGroupIds, visibleGroupChannelKeys } from "./channel-groups";
import { ChatIcon } from "./chat-icons";
import "./sidebar-organization.css";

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
    <h3>
      <button type="button" aria-expanded={!collapsed} aria-controls={panelId} ref={hidesCurrent ? currentRef : undefined}
        className="rail-channel-group-toggle" data-current={hidesCurrent || undefined} onClick={() => onToggle(group.id)}>
        <span className="channel-label" title={group.name}>{group.name}</span><ChatIcon name="chevronDown" />
        {hidesCurrent && <span className="sr-only">Current channel in this group</span>}
      </button>
    </h3>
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
  onDismiss?: () => void;
  children: ReactNode;
}) {
  return <div className="direct-message-row">
    {children}
    {onDismiss && <button type="button" className="direct-message-dismiss" disabled={pending} aria-label={`Close direct message with ${name}`}
      title="Close direct message" onClick={onDismiss}><ChatIcon name="close" /></button>}
  </div>;
}
