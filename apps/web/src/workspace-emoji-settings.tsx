import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { workspaceEmojiNamePattern } from "@eldstad/protocol";
import type { WorkspaceEmoji } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { avatarTypes, AvatarPreparationError, prepareAvatar } from "./prepare-avatar";
import { WorkspaceEmojiImage, workspaceEmojiLabel } from "./workspace-emoji-image";

type Change = { kind: "upload" } | { kind: "retire"; id: string };

export function WorkspaceEmojiSettings({ onChanged, onPendingChange, onSessionExpired }: {
  onChanged: () => void; onPendingChange: (pending: boolean) => void; onSessionExpired: () => void;
}) {
  const id = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController>(null);
  const [emoji, setEmoji] = useState<WorkspaceEmoji[]>();
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState("");
  const [file, setFile] = useState<File>();
  const [pending, setPending] = useState<Change>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void api.workspaceEmoji(controller.signal).then((result) => {
      if (!controller.signal.aborted) setEmoji(result.emoji);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load custom emoji. Try again."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (!request.current) return;
    request.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  async function update(change: Change, save: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(change);
    onPendingChange(true);
    setError("");
    setNotice("");
    try {
      await save(controller.signal);
      if (!controller.signal.aborted) onChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(cause instanceof AvatarPreparationError ? cause.message : messageForError(cause,
        change.kind === "upload" ? "Could not upload the emoji. Try again." : "Could not remove the emoji. Try again."));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
      }
    }
  }

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || pending) return;
    const normalized = name.trim().toLowerCase();
    if (!workspaceEmojiNamePattern.test(normalized)) {
      setError("Enter a valid emoji name.");
      setNotice("");
      nameInput.current?.focus();
      return;
    }
    void update({ kind: "upload" }, async (signal) => {
      const image = await prepareAvatar(file, signal, "contain");
      signal.throwIfAborted();
      const { emoji: added } = await api.uploadWorkspaceEmoji(normalized, image, signal);
      if (signal.aborted) return;
      setEmoji((current = []) => [...current.filter(({ id }) => id !== added.id), added]
        .sort((left, right) => left.name.localeCompare(right.name)));
      setName("");
      setFile(undefined);
      if (fileInput.current) fileInput.current.value = "";
      setNotice(`Added ${workspaceEmojiLabel(added.name)}.`);
      nameInput.current?.focus();
    });
  }

  function retire(removed: WorkspaceEmoji) {
    void update({ kind: "retire", id: removed.id }, async (signal) => {
      await api.retireWorkspaceEmoji(removed.id, signal);
      if (signal.aborted) return;
      setEmoji((current = []) => current.filter(({ id }) => id !== removed.id));
      setNotice(`Removed ${workspaceEmojiLabel(removed.name)} from the picker.`);
      nameInput.current?.focus();
    });
  }

  if (!emoji) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading custom emoji…</p>;

  return <div className="settings-panel-stack">
    <form className="channel-form workspace-emoji-form" onSubmit={upload}>
      <label htmlFor={`${id}-name`}>Emoji name</label>
      <input id={`${id}-name`} ref={nameInput} type="text" value={name} required maxLength={32} autoCapitalize="none"
        autoComplete="off" spellCheck={false} readOnly={Boolean(pending)} aria-describedby={`${id}-name-hint`}
        onChange={(event) => { setName(event.currentTarget.value); setError(""); setNotice(""); }} />
      <p id={`${id}-name-hint`} className="input-hint">Use 2–32 letters, numbers, hyphens, or underscores. Start with a letter or number.</p>
      <label htmlFor={`${id}-image`}>Emoji image</label>
      <input id={`${id}-image`} ref={fileInput} type="file" required accept={avatarTypes.join(",")} disabled={Boolean(pending)}
        aria-describedby={`${id}-image-hint`}
        onChange={(event) => { setFile(event.currentTarget.files?.[0]); setError(""); setNotice(""); }} />
      <p id={`${id}-image-hint`} className="input-hint">PNG, JPEG, or WebP.</p>
      <button type="submit" className="primary" disabled={!name.trim() || !file || Boolean(pending)}>
        {pending?.kind === "upload" ? "Uploading…" : "Upload emoji"}
      </button>
    </form>
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {emoji.length ? <section className="members-group" aria-label="Uploaded emoji">
      <p className="input-hint">Removing an emoji takes it out of the picker. Existing reactions stay visible.</p>
      <ul className="members-list">
        {emoji.map((entry) => <li key={entry.id}>
          <div className="members-row">
            <span className="workspace-emoji-name"><WorkspaceEmojiImage id={entry.id} />{workspaceEmojiLabel(entry.name)}</span>
            <button type="button" className="secondary" aria-label={`Remove ${workspaceEmojiLabel(entry.name)}`}
              disabled={Boolean(pending)} onClick={() => retire(entry)}>
              {pending?.kind === "retire" && pending.id === entry.id ? "Removing…" : "Remove"}
            </button>
          </div>
        </li>)}
      </ul>
    </section> : <p className="members-notice">No custom emoji yet.</p>}
  </div>;
}
