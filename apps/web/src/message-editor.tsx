import { useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ApiError, messageForError } from "./api";

export function MessageEditor({ body, version, allowEmpty, onSave, onCancel }: {
  body: string;
  version: number;
  allowEmpty: boolean;
  onSave: (body: string, expectedVersion: number) => Promise<void>;
  onCancel: () => void;
}) {
  const [initial] = useState({ body, version });
  const [draft, setDraft] = useState(initial.body);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const nextBody = draft.trim();
  const canSave = !saving && (allowEmpty || Boolean(nextBody)) && nextBody !== initial.body.trim();

  useLayoutEffect(() => {
    const input = field.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setError("");
    setSaving(true);
    try {
      await onSave(nextBody, initial.version);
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
    <textarea ref={field} aria-label="Edit message" rows={Math.min(7, Math.max(3, initial.body.split("\n").length))}
      maxLength={8000} value={draft} readOnly={saving} onChange={(event) => setDraft(event.currentTarget.value)} />
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="message-editor-actions">
      <button type="button" className="secondary" disabled={saving} onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary" disabled={!canSave}>{saving ? "Saving…" : "Save changes"}</button>
    </div>
  </form>;
}
