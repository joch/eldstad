import { attachmentMaxBytes, attachmentMaxPerMessage } from "@eldstad/protocol";
import type { ChatAttachment, MessageReference, SendMessageInput } from "@eldstad/protocol";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, messageForError } from "./api";
import { useComposerDraftSync } from "./composer-draft-sync";
import { draftStoragePrefix, parseDraftScope, parseSavedDraft, readSavedDrafts, serializeSavedDraft } from "./composer-draft-storage";

type UploadState =
  | { state: "uploading"; progress?: number }
  | { state: "ready"; attachment: ChatAttachment }
  | { state: "failed"; error: string };

export type DraftAttachment = UploadState & {
  id: string;
  file: File;
  previewUrl?: string;
};

export type Draft = {
  text: string;
  references?: MessageReference[];
  attachments: DraftAttachment[];
  sending?: boolean;
  error?: string;
  selectionError?: string;
  attempt?: SendMessageInput;
};

export const EMPTY_DRAFT: Draft = { text: "", attachments: [] };
const PREVIEW_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const UNCONFIRMED_SEND = "Could not confirm delivery. Retry to send safely.";

type ComposerDrafts = { drafts: Record<string, Draft>; saved: Record<string, string> };

function restoreDraft(saved: ReturnType<typeof parseSavedDraft>): Draft {
  if (!saved) return EMPTY_DRAFT;
  return {
    ...saved,
    attachments: [],
    ...(saved.attempt && { error: UNCONFIRMED_SEND }),
  };
}

function loadDrafts(prefix: string): ComposerDrafts {
  const drafts: Record<string, Draft> = {};
  const saved: Record<string, string> = {};
  try {
    for (const [scope, entry] of readSavedDrafts(window.localStorage, prefix)) {
      drafts[scope] = restoreDraft(entry.draft);
      saved[scope] = entry.raw;
    }
  } catch {
    // Browsers can disable local storage. The composer still keeps its drafts in memory.
  }
  return { drafts, saved };
}

export function canSendDraft(draft: Draft, allowAttachments: boolean) {
  if (draft.sending) return false;
  if (draft.attempt) return true;
  if (!draft.attachments.length) return Boolean(draft.text.trim());
  return allowAttachments && draft.attachments.every((entry) => entry.state === "ready");
}

export function useComposerDrafts(onSessionExpired: () => void, userId: string) {
  const storagePrefix = draftStoragePrefix(userId);
  const [collection, setCollection] = useState(() => loadDrafts(storagePrefix));
  const current = useRef(collection);
  const uploads = useRef(new Map<string, AbortController>());
  const previewUrls = useRef(new Set<string>());
  const { onDraftChange, resolveDraft, syncState } = useComposerDraftSync(storagePrefix, collection.drafts, getDraft, (scope, content) => {
    updateDraft(scope, (previous) => !content && !previous.attachments.length ? EMPTY_DRAFT : {
      ...previous, text: content?.text ?? "", references: content?.references, error: undefined,
    }, false);
  }, onSessionExpired);

  useEffect(() => {
    const controllers = uploads.current;
    const urls = previewUrls.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key?.startsWith(storagePrefix)) return;
      const scope = event.key.slice(storagePrefix.length);
      if (!parseDraftScope(scope)) return;
      const draft = getDraft(scope);
      if (draft.sending) return;
      const previous = current.current.saved[scope] ?? null;
      let raw: string | null;
      try {
        if (event.storageArea !== window.localStorage) return;
        raw = window.localStorage.getItem(event.key);
      } catch {
        return;
      }
      if (raw === previous) return;

      const stored = parseSavedDraft(raw, scope);
      const localChanges = draft.attachments.length > 0
        || serializeSavedDraft(draft) !== serializeSavedDraft(restoreDraft(parseSavedDraft(previous, scope)));
      replaceDraft(scope, localChanges ? draft : restoreDraft(stored), stored ? raw : null);
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storagePrefix]);

  function getDraft(scope: string) {
    return current.current.drafts[scope] ?? EMPTY_DRAFT;
  }

  function replaceDraft(scope: string, draft: Draft, raw: string | null) {
    const drafts = { ...current.current.drafts };
    if (draft === EMPTY_DRAFT) delete drafts[scope];
    else drafts[scope] = draft;
    const saved = { ...current.current.saved };
    if (raw === null) delete saved[scope];
    else saved[scope] = raw;
    current.current = { drafts, saved };
    setCollection(current.current);
  }

  function updateDraft(scope: string, update: (draft: Draft) => Draft, sync = true) {
    const previous = getDraft(scope);
    const next = update(previous);
    if (previous === next) return;
    let raw: string | null = current.current.saved[scope] ?? null;
    const serialized = serializeSavedDraft(next);
    if (serialized !== serializeSavedDraft(previous) || (previous.sending && !next.sending)) {
      const key = storagePrefix + scope;
      try {
        const storage = window.localStorage;
        const disk = storage.getItem(key);
        if (previous.sending && !next.sending && disk !== raw) {
          // A late response can finish after another tab has already changed this draft.
          const latest = parseSavedDraft(disk, scope);
          replaceDraft(scope, restoreDraft(latest), latest ? disk : null);
          return;
        }
        if (serialized !== disk) {
          if (serialized === null) storage.removeItem(key);
          else storage.setItem(key, serialized);
        }
        raw = serialized;
      } catch {
        // Keep the current text and send state usable if the write is blocked or the quota is exhausted.
      }
    }
    replaceDraft(scope, next, raw);
    if (sync) onDraftChange(scope, previous, next);
  }

  function isDraftSaved(scope: string): boolean {
    const raw = collection.saved[scope];
    const draft = collection.drafts[scope];
    return Boolean(raw && draft && raw === serializeSavedDraft(draft));
  }

  function releasePreview(url?: string) {
    if (url && previewUrls.current.delete(url)) URL.revokeObjectURL(url);
  }

  function clearDraft(scope: string) {
    for (const { previewUrl } of getDraft(scope).attachments) releasePreview(previewUrl);
    updateDraft(scope, () => EMPTY_DRAFT);
  }

  async function upload(scope: string, channelId: string, { id, file, previewUrl }: DraftAttachment) {
    if (uploads.current.has(id)) return;
    const controller = new AbortController();
    uploads.current.set(id, controller);

    function changeItem(status: UploadState) {
      if (controller.signal.aborted || uploads.current.get(id) !== controller) return;
      updateDraft(scope, (draft) => {
        const entry = draft.attachments.find((item) => item.id === id);
        if (!entry) return draft;
        if (status.state === "uploading" && entry.state === "uploading" && entry.progress === status.progress) return draft;
        return {
          ...draft,
          attachments: draft.attachments.map((item) => item === entry ? { id, file, previewUrl, ...status } : item),
        };
      });
    }

    changeItem({ state: "uploading" });
    try {
      const attachment = await api.uploadAttachment(channelId, id, file, controller.signal,
        (progress) => changeItem({ state: "uploading", progress }));
      changeItem({ state: "ready", attachment });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else changeItem({ state: "failed", error: messageForError(error, "Could not upload this file.") });
    } finally {
      if (uploads.current.get(id) === controller) uploads.current.delete(id);
    }
  }

  function addAttachments(scope: string, channelId: string, files: File[]) {
    const draft = getDraft(scope);
    if (draft.attempt || draft.sending) return;
    const added: DraftAttachment[] = [];
    let selectionError: string | undefined;

    for (const file of files) {
      if (draft.attachments.length + added.length >= attachmentMaxPerMessage) {
        selectionError ??= `You can add up to ${attachmentMaxPerMessage} files per message.`;
        break;
      }
      if (file.size === 0) {
        selectionError ??= `${file.name} is empty.`;
        continue;
      }
      if (file.size > attachmentMaxBytes) {
        selectionError ??= `${file.name} is larger than ${attachmentMaxBytes / 1024 ** 2} MB.`;
        continue;
      }
      const previewUrl = PREVIEW_TYPES.has(file.type) ? URL.createObjectURL(file) : undefined;
      if (previewUrl) previewUrls.current.add(previewUrl);
      added.push({ id: crypto.randomUUID(), file, previewUrl, state: "uploading" });
    }

    updateDraft(scope, (previous) => ({
      ...previous,
      attachments: [...previous.attachments, ...added],
      selectionError,
      error: undefined,
    }));
    for (const attachment of added) void upload(scope, channelId, attachment);
  }

  function retryAttachment(scope: string, channelId: string, id: string) {
    const draft = getDraft(scope);
    const attachment = draft.attachments.find((item) => item.id === id);
    if (draft.attempt || draft.sending || attachment?.state !== "failed") return;
    void upload(scope, channelId, attachment);
  }

  function removeAttachment(scope: string, channelId: string, id: string) {
    const draft = getDraft(scope);
    const attachment = draft.attachments.find((item) => item.id === id);
    if (draft.attempt || draft.sending || !attachment) return;
    const controller = uploads.current.get(id);
    uploads.current.delete(id);
    controller?.abort();
    releasePreview(attachment.previewUrl);
    updateDraft(scope, (previous) => ({
      ...previous,
      attachments: previous.attachments.filter((item) => item.id !== id),
      selectionError: undefined,
      error: undefined,
    }));
    // If the upload reached the server but this request fails, its draft will expire there.
    void api.discardAttachment(channelId, id).catch(() => {});
  }

  return { drafts: collection.drafts, getDraft, updateDraft, clearDraft, addAttachments, retryAttachment, removeAttachment, isDraftSaved,
    resolveDraft, syncState };
}
