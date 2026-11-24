import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { WorkspaceSettings as SettingsData, WorkspaceSummary } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { WorkspacePeople } from "./manage-members";
import { SettingsDialog } from "./settings-dialog";
import type { SettingsSection } from "./settings-dialog";

type SettingsCallbacks = {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
};
type WorkspaceSection = "general" | "people";
type GeneralFields = { name: string; defaultChannelId: string };

function WorkspaceGeneral({ onChanged, onPendingChange, onSessionExpired }: SettingsCallbacks) {
  const id = useId();
  const request = useRef<AbortController>(null);
  const [settings, setSettings] = useState<SettingsData>();
  const [draft, setDraft] = useState<Partial<GeneralFields>>({});
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const name = draft.name ?? settings?.workspace.name ?? "";
  const selectedId = draft.defaultChannelId ?? settings?.defaultChannelId;
  const defaultChannelId = settings?.channels.find(({ id }) => id === selectedId)?.id ?? "";
  const canSave = Boolean(name.trim() && defaultChannelId && settings
    && (name.trim() !== settings.workspace.name || defaultChannelId !== settings.defaultChannelId));

  useEffect(() => {
    const controller = new AbortController();
    api.workspaceSettings(controller.signal).then((data) => {
      if (!controller.signal.aborted) setSettings(data);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load workspace settings. Try again."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (!request.current) return;
    request.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  function edit(fields: Partial<GeneralFields>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError("");
    setSaved(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    onPendingChange(true);
    setError("");
    setSaved(false);
    try {
      const updated = await api.updateWorkspaceSettings({ name: name.trim(), defaultChannelId }, controller.signal);
      if (controller.signal.aborted) return;
      setSettings(updated);
      setDraft({});
      setSaved(true);
      onChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save workspace settings. Try again."));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading workspace settings…</p>;

  return <form className="channel-form" onSubmit={save}>
    <label htmlFor={`${id}-name`}>Workspace name</label>
    <input id={`${id}-name`} type="text" maxLength={80} required value={name} readOnly={pending}
      onChange={(event) => edit({ name: event.currentTarget.value })} />
    <label htmlFor={`${id}-channel`}>Default channel</label>
    <select id={`${id}-channel`} aria-describedby={`${id}-channel-hint`} disabled={pending} required value={defaultChannelId}
      onChange={(event) => edit({ defaultChannelId: event.currentTarget.value })}>
      <option value="" disabled>Choose a channel</option>
      {settings.channels.map(({ id, name }) => <option key={id} value={id}>#{name}</option>)}
    </select>
    <p id={`${id}-channel-hint`} className="input-hint">Members land here when they open the workspace without a conversation link.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    {saved && <p className="members-notice" role="status">Workspace settings saved.</p>}
    <button type="submit" className="primary" disabled={pending || !canSave}>{pending ? "Saving…" : "Save changes"}</button>
  </form>;
}

export function WorkspaceSettings({ workspace, onClose, onChanged, onSessionExpired }: {
  workspace: WorkspaceSummary;
  onClose: () => void;
  onChanged: () => void;
  onSessionExpired: () => void;
}) {
  const [section, setSection] = useState<WorkspaceSection>("general");
  const [peopleVisited, setPeopleVisited] = useState(false);
  const [pending, setPending] = useState(false);
  const sections: SettingsSection<WorkspaceSection>[] = [];
  const active = workspace.canManageSettings && workspace.canManageMembers
    ? section : workspace.canManageSettings ? "general" : "people";
  if (workspace.canManageSettings) {
    sections.push({ id: "general", label: "General", icon: "settings",
      panel: <WorkspaceGeneral onChanged={onChanged} onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }
  if (workspace.canManageMembers) {
    sections.push({ id: "people", label: "People", icon: "people",
      panel: (peopleVisited || active === "people") && <WorkspacePeople workspace={workspace} onChanged={onChanged}
        onPendingChange={setPending} onSessionExpired={onSessionExpired} /> });
  }

  return <SettingsDialog title="Workspace settings" subtitle={workspace.name} closeLabel="Close workspace settings"
    sections={sections} active={active} pending={pending} onClose={onClose} onSelect={(next) => {
      setSection(next);
      if (next === "people") setPeopleVisited(true);
    }} />;
}
