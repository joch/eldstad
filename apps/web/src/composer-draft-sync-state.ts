import type { ComposerDraftContent, SyncedComposerDraft } from "@eldstad/protocol";

export type DraftSyncState = {
  revision: number;
  pending?: ComposerDraftContent | null;
  cleared?: ComposerDraftContent;
  conflict?: SyncedComposerDraft;
};

export const EMPTY_DRAFT_SYNC: DraftSyncState = { revision: 0 };

// Draft text renders through the draft collection. Only the conflict notice
// depends on sync metadata, so a save acknowledgement needs no editor render.
export function draftConflictChanged(previous: DraftSyncState | undefined, next: DraftSyncState) {
  return previous?.conflict?.revision !== next.conflict?.revision;
}

export function draftText({ text, references }: ComposerDraftContent): ComposerDraftContent | null {
  return text.trim() ? { text, ...(references?.length && { references }) } : null;
}

export function sameDraftText(left: ComposerDraftContent | null | undefined, right: ComposerDraftContent | null | undefined): boolean {
  if (!left || !right) return left === right;
  const references = left.references ?? [];
  return left.text === right.text && references.length === (right.references?.length ?? 0)
    && references.every(({ kind, id, start, end }, index) => {
      const other = right.references![index];
      return kind === other.kind && id === other.id && start === other.start && end === other.end;
    });
}

export function reconcileDraft(state: DraftSyncState, remote: SyncedComposerDraft): DraftSyncState {
  if (remote.revision < state.revision) return state;
  if (state.pending === undefined || sameDraftText(state.pending, remote.content)) return { revision: remote.revision };
  if (remote.revision === state.revision) return state;
  // A successful send or a local clear must preserve text newer than the version it cleared.
  if (state.pending === null) return sameDraftText(state.cleared, remote.content)
    ? { ...state, revision: remote.revision } : { revision: remote.revision };
  return { ...state, conflict: remote };
}

export function acknowledgeDraft(state: DraftSyncState, sent: DraftSyncState, remote: SyncedComposerDraft): DraftSyncState {
  if (state.revision !== sent.revision || state.pending === undefined) return state;
  if (sameDraftText(state.pending, remote.content)) return { revision: remote.revision };
  // Keep edits typed while the previous save was in flight, now based on its confirmed revision.
  return { revision: remote.revision, pending: state.pending, cleared: state.cleared };
}
