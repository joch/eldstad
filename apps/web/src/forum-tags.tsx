import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { forumChannelTagLimit, forumPostTagLimit, forumPostTitleMaxLength, forumTagNameMaxLength, type ChatChannel, type ForumTag } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChatIcon } from "./chat-icons";

export function useForumTags(channel: ChatChannel | undefined, onSessionExpired: () => void) {
  const channelId = channel?.id;
  const [catalog, setCatalog] = useState<{ channelId: string; tags: ForumTag[] }>();
  const [failedChannel, setFailedChannel] = useState<string>();
  const [revision, setRevision] = useState(0);
  const expireSession = useEffectEvent(onSessionExpired);
  useEffect(() => {
    if (!channelId) return;
    const controller = new AbortController();
    setFailedChannel(undefined);
    void api.forumTags(channelId, controller.signal).then(({ tags }) => {
      if (!controller.signal.aborted) setCatalog({ channelId, tags });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) expireSession();
      else setFailedChannel(channelId);
    });
    return () => controller.abort();
  }, [channelId, channel, revision]);
  return {
    tags: catalog?.channelId === channelId ? catalog?.tags : undefined,
    failed: Boolean(channelId && failedChannel === channelId),
    refresh: () => setRevision((value) => value + 1),
  };
}

export function ForumTagLabels({ tags }: { tags?: ForumTag[] }) {
  if (!tags?.length) return null;
  return <span className="forum-tag-labels">{tags.map(({ id, name }) => <span className="forum-tag" key={id}>{name}</span>)}</span>;
}

export function ForumTagOptions({ tags, selected, disabled, onChange }: {
  tags: ForumTag[]; selected: string[]; disabled?: boolean; onChange: (selection: string[]) => void;
}) {
  const applied = selected.filter((id) => tags.some((tag) => tag.id === id));
  return <fieldset className="forum-tag-options" disabled={disabled}>
    <legend>Tags</legend>
    <div>{tags.map(({ id, name }) => {
      const checked = applied.includes(id);
      return <label className="forum-tag" key={id}><input type="checkbox" checked={checked}
        disabled={!checked && applied.length >= forumPostTagLimit}
        onChange={() => onChange(checked ? applied.filter((other) => other !== id) : [...applied, id])} />
        {name}</label>;
    })}</div>
    {applied.length >= forumPostTagLimit && <small>Up to {forumPostTagLimit} tags per post.</small>}
  </fieldset>;
}

function ForumDialog({ title, channelName, icon = "tag", busy, onClose, children }: {
  title: string; channelName: string; icon?: "edit" | "tag"; busy: boolean; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog className="channel-details-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
    <div className="channel-details-sheet">
      <header className="channel-details-header">
        <span className="channel-details-mark"><ChatIcon name={icon} /></span>
        <div><h2 id={titleId}>{title}</h2><p>#{channelName}</p></div>
        <button type="button" className="icon-button" aria-label="Close" disabled={busy} onClick={onClose}><ChatIcon name="close" /></button>
      </header>
      <div className="forum-tag-dialog-body">{children}</div>
    </div>
  </dialog>;
}

function useForumMutation(onSessionExpired: () => void) {
  const lifetime = useRef<AbortController>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  async function mutate(operation: (signal: AbortSignal) => Promise<unknown>, onSuccess: () => void, fallback: string) {
    const signal = lifetime.current?.signal;
    if (!signal || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      await operation(signal);
      if (!signal.aborted) onSuccess();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, fallback));
    } finally {
      sending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return { busy, error, mutate, clearError: () => setError("") };
}

export function ManageForumTags({ channelId, channelName, tags, failed, onReload, onClose, onSessionExpired }: {
  channelId: string; channelName: string; tags?: ForumTag[]; failed: boolean;
  onReload: () => void; onClose: () => void; onSessionExpired: () => void;
}) {
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<string>();
  const [deleting, setDeleting] = useState<ForumTag>();
  const inputRef = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const { busy, error, mutate, clearError } = useForumMutation(onSessionExpired);
  const atLimit = !editing && (tags?.length ?? 0) >= forumChannelTagLimit;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = name.trim();
    if (!next || atLimit || deleting) return;
    void mutate((signal) => editing ? api.renameForumTag(channelId, editing, next, signal) : api.createForumTag(channelId, next, signal), () => {
      setName("");
      setEditing(undefined);
      onReload();
    }, "Could not save this tag. Try again.");
  }

  return <ForumDialog title="Manage tags" channelName={channelName} busy={busy} onClose={onClose}>
    <form className="forum-tag-form" onSubmit={submit}>
      <label htmlFor={nameId}>{editing ? "Rename tag" : "New tag"}</label>
      <div className="forum-tag-form-row">
        <input ref={inputRef} id={nameId} value={name} onChange={(event) => setName(event.currentTarget.value)} maxLength={forumTagNameMaxLength}
          disabled={busy || atLimit || Boolean(deleting)} />
        <button type="submit" className="primary" disabled={busy || atLimit || !name.trim() || Boolean(deleting)}>{editing ? "Save" : "Add tag"}</button>
        {editing && <button type="button" className="secondary" disabled={busy} onClick={() => {
          setName(""); setEditing(undefined); clearError();
        }}>Cancel</button>}
      </div>
      {atLimit && <small>Up to {forumChannelTagLimit} tags per forum.</small>}
    </form>
    {error && <p className="form-error" role="alert">{error}</p>}
    {failed ? <div><p role="alert">Could not load tags.</p><button className="secondary" type="button" onClick={onReload}>Try again</button></div>
      : tags?.length ? <ul className="forum-tag-catalog">{tags.map((tag) => <li key={tag.id}>
        <span>{tag.name}</span>
        <button type="button" className="icon-button" aria-label={`Rename ${tag.name}`} disabled={busy || Boolean(deleting)}
          onClick={() => { setEditing(tag.id); setName(tag.name); clearError(); inputRef.current?.focus(); }}><ChatIcon name="edit" /></button>
        <button type="button" className="icon-button" aria-label={`Delete ${tag.name}`} disabled={busy || Boolean(deleting)}
          onClick={() => { setDeleting(tag); clearError(); }}><ChatIcon name="trash" /></button>
      </li>)}</ul> : tags ? <p className="forum-tag-empty">No tags yet.</p> : <p role="status">Loading tags…</p>}
    {deleting && <div className="forum-tag-confirmation">
      <p>Remove <strong>{deleting.name}</strong> from every post in this forum?</p>
      <div>
        <button type="button" className="secondary" disabled={busy} onClick={() => { setDeleting(undefined); clearError(); }}>Cancel</button>
        <button type="button" className="secondary member-revoke" disabled={busy} onClick={() => void mutate((signal) => api.deleteForumTag(channelId, deleting.id, signal), () => {
          if (deleting.id === editing) { setEditing(undefined); setName(""); }
          setDeleting(undefined);
          onReload();
        }, "Could not delete this tag. Try again.")}>Delete tag</button>
      </div>
    </div>}
  </ForumDialog>;
}

export function EditForumPostTags({ channelName, postTags, tags, onSave, onClose, onSessionExpired }: {
  channelName: string; postTags?: ForumTag[]; tags: ForumTag[]; onSave: (tagIds: string[], signal: AbortSignal) => Promise<void>;
  onClose: () => void; onSessionExpired: () => void;
}) {
  const [selected, setSelected] = useState(() => postTags?.map(({ id }) => id) ?? []);
  const { busy, error, mutate } = useForumMutation(onSessionExpired);
  return <ForumDialog title="Edit post tags" channelName={channelName} busy={busy} onClose={onClose}>
    <form className="forum-tag-form" onSubmit={(event) => {
      event.preventDefault();
      const tagIds = selected.filter((id) => tags.some((tag) => tag.id === id));
      void mutate((signal) => onSave(tagIds, signal), onClose, "Could not update tags. Try again.");
    }}>
      {tags.length ? <ForumTagOptions tags={tags} selected={selected} disabled={busy} onChange={setSelected} /> : <p>No tags are available in this forum.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>Save tags</button>
    </form>
  </ForumDialog>;
}

export function EditForumPostTitle({ channelName, currentTitle, onSave, onClose, onSessionExpired }: {
  channelName: string; currentTitle: string; onSave: (title: string, expectedTitle: string, signal: AbortSignal) => Promise<void>;
  onClose: () => void; onSessionExpired: () => void;
}) {
  const [title, setTitle] = useState(currentTitle);
  const [expectedTitle, setExpectedTitle] = useState(currentTitle);
  const field = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const { busy, error, mutate, clearError } = useForumMutation(onSessionExpired);
  const conflict = expectedTitle !== currentTitle;
  const next = title.trim();
  const canSave = Boolean(next && next !== currentTitle && !conflict && !busy);

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);

  return <ForumDialog title="Edit post title" channelName={channelName} icon="edit" busy={busy} onClose={onClose}>
    <form className="forum-tag-form" onSubmit={(event) => {
      event.preventDefault();
      if (canSave) void mutate((signal) => onSave(next, expectedTitle, signal), onClose, "Could not update the title. Try again.");
    }}>
      <label htmlFor={titleId}>Title</label>
      <div className="forum-tag-form-row">
        <input ref={field} id={titleId} value={title} onChange={(event) => setTitle(event.currentTarget.value)}
          disabled={busy} maxLength={forumPostTitleMaxLength} required />
      </div>
      {conflict && !busy && <div className="forum-tag-confirmation">
        <p role="status">The title changed to <strong>{currentTitle}</strong> while you were editing.</p>
        <div><button type="button" className="secondary" disabled={busy} onClick={() => {
          setExpectedTitle(currentTitle);
          clearError();
        }}>Keep my edit</button></div>
      </div>}
      {error && !conflict && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={!canSave}>Save title</button>
    </form>
  </ForumDialog>;
}
