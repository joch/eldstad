import { attachmentMaxPerMessage, forumPostTagLimit, forumPostTitleMaxLength, messageReferenceLimit } from "@eldstad/protocol";
import type { MessageReference, SendMessageInput } from "@eldstad/protocol";
import type { Draft } from "./composer-attachments";

type DraftScope = { kind: "local" | "shared" | "forum"; channelId: string; threadId?: string };
type SavedDraft = Pick<Draft, "text" | "title" | "tagIds" | "references" | "attempt">;

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxDraftLength = 4000;

export function draftScope(kind: DraftScope["kind"], channelId: string, threadId?: string | null): string {
  return `${kind}:${channelId}:${threadId ?? ""}`;
}

export function parseDraftScope(scope: string): DraftScope | undefined {
  const [kind, channelId, threadId, extra] = scope.split(":");
  if ((kind !== "local" && kind !== "shared" && kind !== "forum") || extra !== undefined || threadId === undefined
    || (kind === "forum" && threadId)
    || !uuidPattern.test(channelId) || (threadId && !uuidPattern.test(threadId))) return;
  return { kind, channelId, ...(threadId && { threadId }) };
}

export function isSyncableDraftScope(key: string) {
  const scope = parseDraftScope(key);
  return Boolean(scope && scope.kind !== "forum");
}

export function draftStoragePrefix(userId: string): string {
  return `eldstad.composer-drafts.v1:${encodeURIComponent(userId)}:`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReferences(value: unknown, text: string): MessageReference[] | undefined {
  if (!Array.isArray(value) || value.length > messageReferenceLimit) return;
  let previousEnd = 0;
  const references: MessageReference[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return;
    const { kind, id, start, end } = entry;
    if ((kind !== "user" && kind !== "channel" && kind !== "role" && kind !== "agent")
      || typeof id !== "string" || id.length === 0 || id.length > 128
      || typeof start !== "number" || !Number.isInteger(start) || start < previousEnd
      || typeof end !== "number" || !Number.isInteger(end) || end <= start || end > text.length) return;
    references.push({ kind, id, start, end });
    previousEnd = end;
  }
  return references;
}

function parseTagIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > forumPostTagLimit || new Set(value).size !== value.length
    || !value.every((id): id is string => typeof id === "string" && uuidPattern.test(id))) return;
  return value;
}

function parseAttempt(value: unknown, text: string, title: string | undefined, tagIds: string[] | undefined,
  scope: DraftScope): SendMessageInput | undefined {
  if (!isRecord(value)) return;
  const { idempotencyKey, body, threadId, attachmentIds } = value;
  if (typeof idempotencyKey !== "string" || !uuidPattern.test(idempotencyKey)
    || (typeof threadId !== "string" && threadId !== null)
    || (scope.kind === "forum" && !title?.trim())
    || body !== text.trim() || threadId !== (scope.threadId ?? null) || value.title !== (title?.trim() || undefined)) return;
  const references = parseReferences(value.references, body);
  if (value.references !== undefined && !references) return;
  const attemptTags = scope.kind === "forum" ? parseTagIds(value.tagIds) : undefined;
  if (value.tagIds !== undefined && !attemptTags) return;
  if ((attemptTags?.length ?? 0) !== (tagIds?.length ?? 0) || attemptTags?.some((id, index) => id !== tagIds?.[index])) return;

  let ids: string[] | undefined;
  if (attachmentIds !== undefined) {
    if (!Array.isArray(attachmentIds) || attachmentIds.length > attachmentMaxPerMessage
      || new Set(attachmentIds).size !== attachmentIds.length
      || !attachmentIds.every((id): id is string => typeof id === "string" && uuidPattern.test(id))) return;
    ids = attachmentIds;
  }
  if (scope.kind === "shared" && (ids?.length || references?.length)) return;
  if (!body && !ids?.length) return;

  return {
    idempotencyKey, body, threadId,
    ...(typeof value.title === "string" && { title: value.title }),
    ...(attemptTags?.length && { tagIds: attemptTags }),
    ...(ids?.length && { attachmentIds: ids }),
    ...(references?.length && { references }),
  };
}

export function parseSavedDraft(raw: string | null, scopeKey: string): SavedDraft | undefined {
  const scope = parseDraftScope(scopeKey);
  if (!raw || !scope) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.text !== "string" || parsed.text.length > maxDraftLength) return;
    const { text } = parsed;
    const title = scope.kind === "forum" && typeof parsed.title === "string"
      && parsed.title.length <= forumPostTitleMaxLength ? parsed.title : undefined;
    const tagIds = scope.kind === "forum" ? parseTagIds(parsed.tagIds) : undefined;
    const references = parseReferences(parsed.references, text);
    const attempt = parseAttempt(parsed.attempt, text, title, tagIds, scope);
    if (!text.trim() && !title?.trim() && !tagIds?.length && !attempt) return;
    return { text, ...(title?.trim() && { title }), ...(tagIds?.length && { tagIds }), ...(references?.length && { references }), ...(attempt && { attempt }) };
  } catch {
    return;
  }
}

export function serializeSavedDraft({ text, title, tagIds, references, attempt }: SavedDraft): string | null {
  if (!text.trim() && !title?.trim() && !tagIds?.length && !attempt) return null;
  // An attempt contains the IDs of files already uploaded and submitted to the server.
  // The original payload and ID must travel together when retrying an unconfirmed send.
  return JSON.stringify({ text, ...(title?.trim() && { title }), ...(tagIds?.length && { tagIds }), ...(references?.length && { references }), ...(attempt && { attempt }) });
}

export function readSavedDrafts(storage: Storage, prefix: string) {
  const saved = new Map<string, { raw: string; draft: SavedDraft }>();
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const scope = key.slice(prefix.length);
    const raw = storage.getItem(key);
    const draft = parseSavedDraft(raw, scope);
    if (raw && draft) saved.set(scope, { raw, draft });
  }
  return saved;
}
