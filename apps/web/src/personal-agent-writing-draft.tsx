import { useEffect, useId, useRef, useState } from "react";
import { composerDraftTextLimit, personalAgentWritingDraftLimit } from "@eldstad/protocol";
import type { PersonalAgentWritingDraft } from "@eldstad/protocol";
import { messageForError } from "./api";
import { ChatIcon } from "./chat-icons";

type Edit = {
  revision: number;
  text: string;
  conflict?: PersonalAgentWritingDraft;
  error?: string;
};

type EditDraft = (id: string, revision: number, text: string) =>
  Promise<{ draft: PersonalAgentWritingDraft; conflict?: true }>;

const draftConflict = "This draft changed while you were editing. Choose which text to keep.";
const saveDelay = 450;

export function usePersonalAgentWritingDrafts(save: EditDraft) {
  const [edits, setEdits] = useState<ReadonlyMap<string, Edit>>(() => new Map());
  const pending = useRef(new Map<string, Edit>());
  const confirmed = useRef(new Map<string, PersonalAgentWritingDraft>());
  const writes = useRef(new Map<string, Promise<PersonalAgentWritingDraft>>());
  const timers = useRef(new Map<string, number>());

  useEffect(() => {
    const scheduled = timers.current;
    return () => { for (const timer of scheduled.values()) window.clearTimeout(timer); };
  }, []);

  function setEdit(id: string, edit?: Edit) {
    if (edit) pending.current.set(id, edit);
    else pending.current.delete(id);
    setEdits(new Map(pending.current));
  }

  function newest(draft: PersonalAgentWritingDraft) {
    const acknowledged = confirmed.current.get(draft.id);
    return acknowledged && acknowledged.revision > draft.revision ? acknowledged : draft;
  }

  async function write(draft: PersonalAgentWritingDraft) {
    const { id } = draft;
    let current = newest(draft);
    for (let edit = pending.current.get(id); edit; edit = pending.current.get(id)) {
      if (edit.conflict) throw new Error(draftConflict);
      try {
        const result = await save(id, edit.revision, edit.text);
        current = newest(result.draft);
        confirmed.current.set(id, current);
        const latest = pending.current.get(id);
        if (!latest) return current;
        if (current.text === latest.text) {
          setEdit(id);
        } else if (result.conflict) {
          setEdit(id, { ...latest, conflict: current });
          throw new Error(draftConflict);
        } else {
          // Edits made while a save was in flight are based on its acknowledged revision.
          setEdit(id, { text: latest.text, revision: current.revision });
        }
      } catch (error) {
        const latest = pending.current.get(id);
        if (latest && !latest.conflict) {
          setEdit(id, { ...latest, error: messageForError(error, "Could not save the draft. Try again.") });
        }
        throw error;
      }
    }
    return current;
  }

  function flush(draft: PersonalAgentWritingDraft) {
    const { id } = draft;
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    const active = writes.current.get(id);
    if (active) return active;
    if (!pending.current.has(id)) return Promise.resolve(newest(draft));
    const request = write(draft).finally(() => writes.current.delete(id));
    writes.current.set(id, request);
    return request;
  }

  function change(draft: PersonalAgentWritingDraft, text: string) {
    const { id, revision } = newest(draft);
    const prior = pending.current.get(id);
    setEdit(id, { revision: prior?.revision ?? revision, text, conflict: prior?.conflict });
    if (prior?.conflict) return;
    window.clearTimeout(timers.current.get(id));
    // One write per draft at a time, including a send that needs to flush the debounce.
    timers.current.set(id, window.setTimeout(() => void flush(draft).catch(() => {}), saveDelay));
  }

  function resolve(draft: PersonalAgentWritingDraft, keepLocal: boolean) {
    const edit = pending.current.get(draft.id);
    if (!edit?.conflict) return;
    if (!keepLocal) setEdit(draft.id);
    else {
      setEdit(draft.id, { text: edit.text, revision: newest(draft).revision });
      void flush(draft).catch(() => {});
    }
  }

  return { edits, change, flush, resolve };
}

export function PersonalAgentWritingDraftEditor({ draft, drafts, onActivate, onSaveThread }: {
  draft: PersonalAgentWritingDraft;
  drafts: ReturnType<typeof usePersonalAgentWritingDrafts>;
  onActivate: () => void;
  onSaveThread: (draft: PersonalAgentWritingDraft) => Promise<void>;
}) {
  const id = useId();
  const editing = drafts.edits.get(draft.id);
  const text = editing?.text ?? draft.text;
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const savingThread = useRef(false);

  async function saveThread() {
    if (savingThread.current) return;
    savingThread.current = true;
    setSaving(true);
    setActionError("");
    try {
      await onSaveThread(await drafts.flush(draft));
    } catch (error) {
      setActionError(messageForError(error, "Could not save the thread draft. Try again."));
    } finally {
      savingThread.current = false;
      setSaving(false);
    }
  }

  const tooLong = text.length > composerDraftTextLimit;
  return <div className="personal-writing-draft">
    <label htmlFor={id}>{draft.title}</label>
    <textarea id={id} value={text} rows={Math.max(4, Math.min(12, text.split("\n").length + 1))}
      maxLength={personalAgentWritingDraftLimit} readOnly={saving} onFocus={onActivate}
      onBlur={() => void drafts.flush(draft).catch(() => {})} onChange={(event) => {
        setActionError("");
        drafts.change(draft, event.currentTarget.value);
      }} />
    {editing?.conflict ? <div className="personal-writing-draft-feedback">
      <p className="form-error" role="alert">{draftConflict}</p>
      <div className="personal-agent-buttons">
        <button type="button" className="secondary" onClick={() => drafts.resolve(draft, true)}>Keep my text</button>
        <button type="button" className="secondary" onClick={() => drafts.resolve(draft, false)}>Use saved text</button>
      </div>
    </div> : editing?.error && <div className="personal-writing-draft-feedback">
      <p className="form-error" role="alert">{editing.error}</p>
      <button type="button" className="secondary" onClick={() => void drafts.flush(draft).catch(() => {})}>Retry save</button>
    </div>}
    {draft.thread && <div className="personal-writing-draft-feedback">
      <button type="button" className="secondary" disabled={saving || !text.trim() || tooLong || Boolean(editing?.conflict)}
        onClick={() => void saveThread()}><ChatIcon name="reply" />{saving ? "Saving…" : "Save as thread draft"}</button>
      {tooLong && <p className="personal-agent-status">Shorten this to {composerDraftTextLimit.toLocaleString()} characters to save it as a reply.</p>}
      {actionError && !editing?.conflict && !editing?.error && <p className="form-error" role="alert">{actionError}</p>}
    </div>}
  </div>;
}
