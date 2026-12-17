import { useEffect, useId, useRef, useState } from "react";
import type { DragEventHandler, ReactNode } from "react";
import type { ChatChannel, ChatChannelDirectory, FederationChannel, WorkspaceChannelGroup } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { channelGroupKey, maxChannelGroupName, moveChannelGroup } from "./channel-groups";
import { ChatIcon } from "./chat-icons";
import { OptionPicker } from "./search-channel-picker";
import "./workspace-channels.css";

type ChannelRow = { kind: "channel"; channel: ChatChannel } | { kind: "shared"; channel: FederationChannel };
type GroupEditor =
  | { kind: "create"; name: string }
  | { kind: "rename"; groupId: string; name: string }
  | { kind: "remove"; groupId: string }
  | { kind: "move"; channelKey: string; destinationId: string };

function GroupHeading({ name, actions, grip, dropEdge, onDragOver, onDrop }: {
  name: string;
  actions?: ReactNode;
  grip?: ReactNode;
  dropEdge?: "before" | "after";
  onDragOver?: DragEventHandler<HTMLElement>;
  onDrop?: DragEventHandler<HTMLElement>;
}) {
  return <header className="workspace-channel-group-heading" data-drop-edge={dropEdge}
    onDragOver={onDragOver} onDrop={onDrop}>
    <h4>{grip}{name}</h4>
    {actions}
  </header>;
}

export function WorkspaceChannels({
  directory, sharedChannels, refreshFailed, onRefresh, onSessionExpired, onPendingChange, onOpenChannel, onOpenArchivedChannel, onCreateChannel,
}: {
  directory?: ChatChannelDirectory;
  sharedChannels: readonly FederationChannel[];
  refreshFailed: boolean;
  onRefresh: () => Promise<boolean>;
  onSessionExpired: () => void;
  onPendingChange: (pending: boolean) => void;
  onOpenChannel: (id: string) => void;
  onOpenArchivedChannel: (id: string) => void;
  onCreateChannel: () => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const lifetime = useRef<AbortController>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const [editor, setEditor] = useState<GroupEditor>();
  const [pending, setPending] = useState<"saving" | "refreshing">();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const dragSource = useRef<{ id: string; expected: string[] }>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; edge: "before" | "after" }>();

  const groups = directory?.channelGroups ?? [];
  const canReorder = (directory?.workspace.role === "owner" || directory?.workspace.role === "admin") && groups.length > 1;
  const reorderIds = groups.map(({ id }) => id);
  const localChannels = (directory?.channels ?? []).filter((channel) => !channel.direct);
  const archivedChannels = directory?.archivedChannels ?? [];
  const channelRows = new Map<string, ChannelRow>();
  for (const channel of localChannels) channelRows.set(channelGroupKey("channel", channel.id), { kind: "channel", channel });
  for (const channel of sharedChannels) channelRows.set(channelGroupKey("shared", channel.id), { kind: "shared", channel });

  const groupByChannel = new Map<string, WorkspaceChannelGroup>();
  for (const group of groups) for (const key of group.channels) groupByChannel.set(key, group);
  const ungroupedKeys = [...channelRows.keys()].filter((key) => !groupByChannel.has(key));
  const canChange = !pending && !refreshFailed;
  const managedGroups = groups.filter((group) => group.canManage);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  function focusAfterUpdate(target: HTMLElement | null, fallbackId?: string) {
    requestAnimationFrame(() => {
      const fallback = fallbackId ? document.getElementById(fallbackId) : null;
      const element = target?.isConnected && !target.matches(":disabled") ? target
        : fallback && !fallback.matches(":disabled") ? fallback : heading.current;
      element?.focus({ preventScroll: true });
    });
  }

  function toggleEditor(next: GroupEditor, button: HTMLButtonElement, open: boolean) {
    setError("");
    setStatus("");
    opener.current = open ? null : button;
    setEditor(open ? undefined : next);
  }

  function closeEditor() {
    setEditor(undefined);
    setError("");
    focusAfterUpdate(opener.current);
    opener.current = null;
  }

  async function run({
    mutate, failure, success, focusId,
  }: {
    mutate?: (signal: AbortSignal) => Promise<unknown>;
    failure?: string;
    success?: string;
    focusId?: string;
  } = {}) {
    const signal = lifetime.current?.signal;
    if (!signal || inFlight.current || (mutate && refreshFailed)) return;
    inFlight.current = true;
    setError("");
    setStatus("");
    setPending(mutate ? "saving" : "refreshing");
    onPendingChange(true);
    try {
      let mutationError: string | undefined;
      if (mutate) {
        try {
          await mutate(signal);
        } catch (cause) {
          if (signal.aborted) return;
          if (cause instanceof ApiError && cause.status === 401) {
            onSessionExpired();
            return;
          }
          mutationError = messageForError(cause, failure ?? "Could not save changes. Try again.");
        }
      }
      if (signal.aborted) return;
      setPending("refreshing");
      const refreshed = await onRefresh();
      if (signal.aborted) return;
      if (mutationError) {
        setError(mutationError);
        return;
      }
      if (mutate) {
        setEditor(undefined);
        setStatus(success ?? "");
      }
      if (!refreshed) setError(mutate ? "Changes were saved, but the channel list could not be refreshed." : "Could not refresh the channel list.");
      focusAfterUpdate(refreshed ? opener.current : null, refreshed ? focusId : undefined);
    } catch {
      if (!signal.aborted) setError("Could not refresh the channel list. Try again.");
    } finally {
      inFlight.current = false;
      if (!signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
      }
    }
  }

  function reorder(sourceId: string, targetId: string, expectedGroupIds: string[], focusId?: string, fallbackId?: string) {
    if (!canReorder || !canChange || editor) return;
    const groupIds = moveChannelGroup(expectedGroupIds, sourceId, targetId);
    if (!groupIds) return;
    opener.current = focusId ? document.getElementById(focusId) as HTMLButtonElement | null : null;
    const name = groups.find(({ id }) => id === sourceId)?.name;
    void run({
      mutate: (signal) => api.reorderChannelGroups({ expectedGroupIds, groupIds }, signal),
      failure: "Could not reorder the channel groups. Try again.",
      success: name ? `Moved ${name} to position ${groupIds.indexOf(sourceId) + 1} of ${groupIds.length}.` : "Reordered channel groups.",
      focusId: fallbackId,
    });
  }

  function groupNameEditor(kind: "create" | "rename", name: string, group?: WorkspaceChannelGroup) {
    const fieldId = `${id}-group-name`;
    const unchanged = kind === "rename" && name.trim() === group?.name;
    return <form className="workspace-channel-editor members-form" onSubmit={(event) => {
      event.preventDefault();
      const value = name.trim();
      if (!canChange || !value || unchanged) return;
      if (kind === "create") {
        if (!directory?.canCreateChannel) return;
        void run({
          mutate: (signal) => api.createChannelGroup(value, signal),
          failure: "Could not create the channel group. Try again.",
          success: `Created the ${value} group.`,
        });
      } else if (group?.canManage) {
        void run({
          mutate: (signal) => api.renameChannelGroup(group.id, value, signal),
          failure: "Could not rename the channel group. Try again.",
          success: `Renamed the group to ${value}.`,
        });
      }
    }}>
      <label htmlFor={fieldId}>Group name</label>
      <div className="members-input-row">
        <input id={fieldId} autoFocus value={name} required
          maxLength={maxChannelGroupName} autoComplete="off" readOnly={!canChange}
          onChange={(event) => {
            const value = event.target.value;
            setEditor((current) => current?.kind === kind ? { ...current, name: value } : current);
            setError("");
          }} />
      </div>
      {error && !refreshFailed && <p className="form-error" role="alert">{error}</p>}
      <div className="workspace-channel-editor-actions">
        <button className="primary" type="submit" disabled={!canChange || !name.trim() || unchanged}>{kind === "create" ? "Create" : "Save"}</button>
        <button className="secondary" type="button" onClick={closeEditor} disabled={Boolean(pending)}>Cancel</button>
        {group && <button className="text-button workspace-channel-remove" type="button" disabled={!canChange}
          onClick={() => { setError(""); setEditor({ kind: "remove", groupId: group.id }); }}>Remove group</button>}
      </div>
    </form>;
  }

  function renderMoveEditor(key: string, name: string, options: { id: string; label: string }[]) {
    if (editor?.kind !== "move" || editor.channelKey !== key || !options.length) return null;
    const destinationId = options.some((option) => option.id === editor.destinationId) ? editor.destinationId : options[0].id;
    const source = groupByChannel.get(key);
    return <form className="workspace-channel-editor" aria-label={`Move #${name}`} onSubmit={(event) => {
      event.preventDefault();
      const groupId = destinationId || source?.id;
      if (!canChange || !groupId) return;
      const label = options.find(({ id }) => id === destinationId)?.label;
      void run({
        mutate: (signal) => api.setChannelGroupAssignment(groupId, key, Boolean(destinationId), signal),
        failure: "Could not move this channel. Try again.",
        success: label ? `Moved #${name} to ${label}.` : undefined,
        focusId: `workspace-channel-move-${key}`,
      });
    }}>
      <OptionPicker label="Move to group" options={options} value={destinationId} disabled={!canChange} stacked
        onChange={(destinationId) => { setError(""); setEditor({ kind: "move", channelKey: key, destinationId }); }} />
      {error && !refreshFailed && <p className="form-error" role="alert">{error}</p>}
      <div className="workspace-channel-editor-actions">
        <button className="primary" type="submit" disabled={!canChange}>Move</button>
        <button className="secondary" type="button" onClick={closeEditor} disabled={Boolean(pending)}>Cancel</button>
      </div>
    </form>;
  }

  function moveOptions(row: ChannelRow, key: string) {
    if (row.kind === "channel" ? Boolean(row.channel.archivedAt) : directory?.workspace.role !== "owner") return [];
    const source = groupByChannel.get(key);
    if (source && !source.canManage) return [];
    return [
      ...managedGroups.filter((group) => group.id !== source?.id).map(({ id, name }) => ({ id, label: name })),
      ...(source ? [{ id: "", label: "Ungrouped" }] : []),
    ];
  }

  function renderChannel(row: ChannelRow, key: string) {
    const { channel } = row;
    const local = row.kind === "channel" ? row.channel : undefined;
    const archived = Boolean(local?.archivedAt);
    const canManage = local?.canManageSettings || local?.canShare;
    const options = moveOptions(row, key);
    const isMoving = editor?.kind === "move" && editor.channelKey === key;
    const description = row.kind === "shared" ? `Shared from ${row.channel.workspaceName}`
      : row.channel.sharedWith ? `Shared with ${row.channel.sharedWith}` : undefined;
    const label = <><span className="channel-entry-mark" aria-hidden="true">
      {row.kind === "shared" || row.channel.sharedWith ? <ChatIcon name="link" />
        : row.channel.visibility === "private" ? <span className="private-lock" /> : <span className="hash">#</span>}
    </span><span className="workspace-channel-label">
      <span>{channel.name}</span>{description && <small>{description}</small>}
    </span></>;
    return <li key={key}>
      <div className="workspace-channel-row">
        {archived ? <button className="workspace-channel-open" type="button" aria-label={`View #${channel.name} history`}
          disabled={Boolean(pending)} onClick={() => onOpenArchivedChannel(channel.id)}>{label}</button>
          : canManage
          ? <button className="workspace-channel-open" id={`workspace-channel-settings-${channel.id}`} type="button"
            aria-label={`Open #${channel.name} settings`} disabled={Boolean(pending)} onClick={() => onOpenChannel(channel.id)}>
            {label}<span className="workspace-channel-chevron"><ChatIcon name="chevronDown" /></span>
          </button>
          : <span className="workspace-channel-label-static">{label}</span>}
        {archived && canManage && <button className="text-button workspace-channel-action" type="button"
          id={`workspace-channel-settings-${channel.id}`} aria-label={`Open #${channel.name} settings`} disabled={Boolean(pending)}
          onClick={() => onOpenChannel(channel.id)}>Settings</button>}
        {options.length > 0 && <button className="text-button workspace-channel-action" type="button" disabled={!canChange}
          id={`workspace-channel-move-${key}`} aria-label={`Move #${channel.name}`} aria-expanded={isMoving}
          onClick={(event) => toggleEditor({ kind: "move", channelKey: key, destinationId: options[0].id }, event.currentTarget, isMoving)}>
          Move
        </button>}
      </div>
      {renderMoveEditor(key, channel.name, options)}
    </li>;
  }

  function renderRows(keys: string[], label: string) {
    const rows = keys.flatMap((key) => {
      const row = channelRows.get(key);
      return row ? [renderChannel(row, key)] : [];
    });
    return rows.length ? <ul className="workspace-channel-rows" aria-label={label}>{rows}</ul>
      : <p className="workspace-channel-empty">No channels in this group.</p>;
  }

  function isEditorVisible() {
    if (!editor) return false;
    if (editor.kind === "create") return Boolean(directory?.canCreateChannel);
    if (editor.kind !== "move") return managedGroups.some(({ id }) => id === editor.groupId);
    const row = channelRows.get(editor.channelKey);
    return Boolean(row && moveOptions(row, editor.channelKey).length);
  }

  return <div className="workspace-channel-directory" onKeyDown={(event) => {
    if (!editor || event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (!pending) closeEditor();
  }}>
    <header className="workspace-channels-heading">
      <div>
        <h3 id="workspace-channels-heading" ref={heading} tabIndex={-1}>Channels</h3>
        <p>{canReorder ? "Reorder groups here to change the sidebar for everyone. Open a channel to edit its settings."
          : "Open a channel to edit its settings, or move it between sidebar groups."}</p>
      </div>
      {directory?.canCreateChannel && <div className="workspace-channels-actions">
        <button type="button" className="secondary" disabled={!canChange}
          aria-expanded={editor?.kind === "create"}
          onClick={(event) => toggleEditor({ kind: "create", name: "" }, event.currentTarget, editor?.kind === "create")}>
          New group
        </button>
        <button type="button" id="workspace-new-channel" className="primary" disabled={!canChange} onClick={onCreateChannel}>
          <ChatIcon name="plus" />New channel
        </button>
      </div>}
    </header>
    {pending ? <p className="input-hint" role="status">{pending === "saving" ? "Saving changes…" : "Refreshing channels…"}</p>
      : <span className="sr-only" role="status">{status}</span>}
    {error && (!isEditorVisible() || refreshFailed) && <p className="form-error" role="alert">{error}</p>}
    {refreshFailed && !pending && <div className="workspace-channel-refresh">
      {!error && <p className="form-error" role="alert">Could not refresh the channel list.</p>}
      <button type="button" className="secondary" onClick={() => void run()}>Retry refresh</button>
    </div>}
    {editor?.kind === "create" && directory?.canCreateChannel && groupNameEditor("create", editor.name)}
    {groups.map((group, index) => {
      const renaming = editor?.kind === "rename" && editor.groupId === group.id;
      const removing = editor?.kind === "remove" && editor.groupId === group.id;
      return <section key={group.id} className="workspace-channel-group" aria-label={group.name}>
        <GroupHeading name={group.name}
          dropEdge={dropTarget?.id === group.id ? dropTarget.edge : undefined}
          grip={canReorder && <span className="workspace-group-grip" aria-hidden="true" draggable={canChange && !editor}
            onDragStart={(event) => {
              if (!canChange || editor) { event.preventDefault(); return; }
              dragSource.current = { id: group.id, expected: reorderIds };
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", group.name);
            }}
            onDragEnd={() => { dragSource.current = null; setDropTarget(undefined); }}>⠿</span>}
          onDragOver={canReorder ? (event) => {
            const source = dragSource.current;
            if (!source || !canChange || editor) return;
            if (source.id === group.id) { setDropTarget(undefined); return; }
            const from = source.expected.indexOf(source.id);
            const to = source.expected.indexOf(group.id);
            if (from < 0 || to < 0) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            const edge = from < to ? "after" : "before";
            setDropTarget((previous) => previous?.id === group.id && previous.edge === edge ? previous : { id: group.id, edge });
          } : undefined}
          onDrop={canReorder ? (event) => {
            const source = dragSource.current;
            if (!source) return;
            event.preventDefault();
            dragSource.current = null;
            setDropTarget(undefined);
            reorder(source.id, group.id, source.expected);
          } : undefined}
          actions={(canReorder || group.canManage) && <div className="workspace-group-actions">
            {canReorder && (["up", "down"] as const).map((direction) => {
              const next = groups[index + (direction === "up" ? -1 : 1)];
              const buttonId = `${id}-${group.id}-${direction}`;
              const oppositeId = `${id}-${group.id}-${direction === "up" ? "down" : "up"}`;
              return <button key={direction} id={buttonId} type="button"
                className="text-button workspace-channel-action workspace-group-move" data-direction={direction}
                aria-label={`Move ${group.name} ${direction}`} title={`Move ${direction}`}
                disabled={!next || !canChange || !!editor}
                onClick={() => next && reorder(group.id, next.id, reorderIds, buttonId, oppositeId)}>
                <ChatIcon name="arrowUp" />
              </button>;
            })}
            {group.canManage && <button type="button" className="text-button workspace-channel-action"
              aria-label={`Rename ${group.name}`} aria-expanded={renaming || removing} disabled={!canChange}
              onClick={(event) => toggleEditor({ kind: "rename", groupId: group.id, name: group.name }, event.currentTarget, renaming || removing)}>
              Rename
            </button>}
          </div>} />
        {group.canManage && renaming && groupNameEditor("rename", editor.name, group)}
        {group.canManage && removing && <div className="workspace-channel-editor" role="group" aria-label={`Remove ${group.name}`}>
          <p>Remove {group.name}? Its channels will appear under Ungrouped.</p>
          {error && !refreshFailed && <p className="form-error" role="alert">{error}</p>}
          <div className="workspace-channel-editor-actions">
            <button type="button" className="primary" disabled={!canChange} onClick={() => void run({
              mutate: (signal) => api.removeChannelGroup(group.id, signal),
              failure: "Could not remove the channel group. Try again.",
              success: `Removed the ${group.name} group.`,
            })}>Remove group</button>
            <button type="button" className="secondary" autoFocus disabled={Boolean(pending)} onClick={closeEditor}>Cancel</button>
          </div>
        </div>}
        {renderRows(group.channels, group.name)}
      </section>;
    })}
    {directory && (ungroupedKeys.length > 0 || !groups.length) && <section className="workspace-channel-group" aria-label="Ungrouped">
      <GroupHeading name="Ungrouped" />{renderRows(ungroupedKeys, "Ungrouped")}
    </section>}
    {archivedChannels.length > 0 && <section className="workspace-channel-group" aria-label="Archived channels">
      <GroupHeading name="Archived channels" />
      <p className="input-hint workspace-channel-archive-hint">Select a channel to read its history.</p>
      <ul className="workspace-channel-rows" aria-label="Archived channels">{archivedChannels.map((channel) =>
        renderChannel({ kind: "channel", channel }, channelGroupKey("channel", channel.id)))}</ul>
    </section>}
    {!directory && !refreshFailed && !pending && <p role="status">Loading channels…</p>}
  </div>;
}
