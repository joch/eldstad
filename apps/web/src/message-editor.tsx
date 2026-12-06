import { useState } from "react";
import type { FormEvent } from "react";
import type { EditMessageInput, MessageReference } from "@eldstad/protocol";
import { ApiError, messageForError } from "./api";
import { ReferenceTextarea } from "./reference-textarea";

export function MessageEditor({ body, references = [], channelId, version, allowEmpty, onSave, onCancel, onSessionExpired }: {
  body: string;
  references?: MessageReference[];
  channelId?: string;
  version: number;
  allowEmpty: boolean;
  onSave: (edit: EditMessageInput) => Promise<void>;
  onCancel: () => void;
  onSessionExpired: () => void;
}) {
  const [initial] = useState({ body, references, version });
  const [draft, setDraft] = useState({ body: initial.body, references: initial.references });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const nextBody = draft.body.trim();
  const leading = draft.body.length - draft.body.trimStart().length;
  const nextReferences = draft.references.filter(({ start, end }) => start >= leading && end <= leading + nextBody.length)
    .map((ref) => ({ ...ref, start: ref.start - leading, end: ref.end - leading }));
  const changed = nextBody !== initial.body.trim() || JSON.stringify(nextReferences) !== JSON.stringify(initial.references);
  const canSave = !saving && (allowEmpty || Boolean(nextBody)) && changed;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setError("");
    setSaving(true);
    try {
      await onSave({ body: nextBody, expectedVersion: initial.version, references: nextReferences });
    } catch (error) {
      setError(error instanceof ApiError && error.status === 409
        ? "This message changed while you were editing. Copy your draft before reopening the editor."
        : messageForError(error, "Could not save changes. Try again."));
      setSaving(false);
    }
  }

  return <form className="message-editor" onSubmit={(event) => void submit(event)} onKeyDown={(event) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    if (!saving) onCancel();
  }}>
    <ReferenceTextarea label="Edit message" rows={Math.min(7, Math.max(3, initial.body.split("\n").length))}
      maxLength={8000} text={draft.body} references={draft.references} channelId={channelId} readOnly={saving} focusAtEnd enableFormatting enableEmojiShortcodes
      onSessionExpired={onSessionExpired} onChange={(body, references) => setDraft({ body, references })} />
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="message-editor-actions">
      <button type="button" className="secondary" disabled={saving} onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary" disabled={!canSave}>{saving ? "Saving…" : "Save changes"}</button>
    </div>
  </form>;
}
