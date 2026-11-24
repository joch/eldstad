import { attachmentMaxBytes, attachmentMaxPerMessage } from "@eldstad/protocol";
import type { ChatAttachment, MessageReference, SendMessageInput } from "@eldstad/protocol";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, messageForError } from "./api";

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

export function canSendDraft(draft: Draft, allowAttachments: boolean) {
  if (draft.sending) return false;
  if (draft.attempt) return true;
  if (!draft.attachments.length) return Boolean(draft.text.trim());
  return allowAttachments && draft.attachments.every((entry) => entry.state === "ready");
}

export function useComposerDrafts(onSessionExpired: () => void) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const current = useRef(drafts);
  const uploads = useRef(new Map<string, AbortController>());
  const previewUrls = useRef(new Set<string>());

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

  function getDraft(scope: string) {
    return current.current[scope] ?? EMPTY_DRAFT;
  }

  function updateDraft(scope: string, update: (draft: Draft) => Draft) {
    const previous = getDraft(scope);
    const next = update(previous);
    if (previous === next) return;
    current.current = { ...current.current, [scope]: next };
    setDrafts(current.current);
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

  return { drafts, getDraft, updateDraft, clearDraft, addAttachments, retryAttachment, removeAttachment };
}
