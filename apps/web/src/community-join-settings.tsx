import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { communityLinkLimit, type WorkspaceCommunityLinks } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";

const fields: { id: keyof WorkspaceCommunityLinks; label: string }[] = [
  { id: "rulesUrl", label: "Community rules" },
  { id: "privacyUrl", label: "Privacy notice" },
  { id: "abuseContactUrl", label: "Abuse or appeal contact" },
];

export function CommunityJoinSettings({ onPendingChange, onSessionExpired }: {
  onPendingChange: (pending: boolean) => void; onSessionExpired: () => void;
}) {
  const id = useId();
  const saving = useRef<AbortController>(null);
  const [links, setLinks] = useState<WorkspaceCommunityLinks>();
  const [draft, setDraft] = useState<WorkspaceCommunityLinks>({});
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const changed = links && fields.some(({ id }) => (draft[id]?.trim() ?? "") !== (links[id] ?? ""));

  useEffect(() => {
    const controller = new AbortController();
    void api.communityJoinLinks(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setLinks(result);
      setDraft(result);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(messageForError(failure, "Could not load the join page settings."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (!saving.current) return;
    saving.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!changed || saving.current) return;
    const controller = new AbortController();
    saving.current = controller;
    setPending(true);
    onPendingChange(true);
    setSaved(false);
    setError("");
    try {
      const updated = await api.saveCommunityJoinLinks(draft, controller.signal);
      if (controller.signal.aborted) return;
      setLinks(updated);
      setDraft(updated);
      setSaved(true);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(messageForError(failure, "Could not save the join page settings. Try again."));
    } finally {
      if (!controller.signal.aborted) {
        saving.current = null;
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  if (!links) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading join page settings…</p>;

  return <form className="channel-form" onSubmit={(event) => void save(event)} aria-busy={pending}>
    <p className="input-hint" id={`${id}-hint`}>Visitors see these links and your workspace name before they join when Community safeguards are on. Use HTTPS links. The abuse contact can also be a mailto link.</p>
    {fields.map(({ id: field, label }) => <div className="community-join-field" key={field}>
      <label htmlFor={`${id}-${field}`}>{label} <span className="input-hint">(optional)</span></label>
      <input type="text" inputMode="url" autoCapitalize="none" spellCheck={false} maxLength={communityLinkLimit}
        id={`${id}-${field}`} aria-describedby={`${id}-hint`} value={draft[field] ?? ""} readOnly={pending}
        onChange={(event) => {
          setDraft({ ...draft, [field]: event.currentTarget.value });
          setSaved(false);
          setError("");
        }} />
    </div>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    {saved && <p className="members-notice" role="status">Join page settings saved.</p>}
    <button className="primary" type="submit" disabled={!changed || pending}>{pending ? "Saving…" : "Save changes"}</button>
  </form>;
}
