import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ComposerDraftContent, SyncedComposerDraft } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import type { Draft } from "./composer-attachments";
import { acknowledgeDraft, draftConflictChanged, draftText, EMPTY_DRAFT_SYNC, reconcileDraft, sameDraftText } from "./composer-draft-sync-state";
import type { DraftSyncState } from "./composer-draft-sync-state";
import { isSyncableDraftScope, parseSavedDraft } from "./composer-draft-storage";
import { nextPollDelay, startPeriodicPoll } from "./periodic-poll";

const POLL_INTERVAL = 12_000;
const SAVE_DELAY = 500;

function readState(scope: string, raw: string | null): DraftSyncState | undefined {
  try {
    if (!raw) return;
    const { revision, pending, cleared } = JSON.parse(raw);
    if (!Number.isSafeInteger(revision) || revision < 0) return;
    if (pending === undefined) return { revision };
    if (pending === null) {
      const previous = cleared && parseSavedDraft(JSON.stringify(cleared), scope);
      return { revision, pending, ...(previous && { cleared: draftText(previous) ?? undefined }) };
    }
    const content = parseSavedDraft(JSON.stringify(pending), scope);
    if (content) return { revision, pending: draftText(content) };
  } catch {
    // Recover the ordinary local draft if its sync metadata is corrupt.
  }
}

function restoreSyncStates(prefix: string, drafts: Record<string, Draft>) {
  const states = new Map<string, DraftSyncState>();
  try {
    const storage = window.localStorage;
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const scope = key.slice(prefix.length);
      if (!isSyncableDraftScope(scope)) continue;
      const state = readState(scope, storage.getItem(key));
      if (state) states.set(scope, state);
    }
  } catch {
    // Synchronization can still run while local storage is denied.
  }
  for (const [scope, draft] of Object.entries(drafts)) {
    if (!isSyncableDraftScope(scope)) continue;
    const content = draftText(draft);
    if (content && !states.has(scope)) states.set(scope, { revision: 0, pending: content });
  }
  return states;
}

export function useComposerDraftSync(storagePrefix: string, initialDrafts: Record<string, Draft>, getDraft: (scope: string) => Draft,
  applyText: (scope: string, content: ComposerDraftContent | null) => void, onSessionExpired: () => void) {
  const prefix = `sync:${storagePrefix}`;
  const [initial] = useState(() => restoreSyncStates(prefix, initialDrafts));
  const states = useRef(initial);
  const [, setConflictVersion] = useState(0);
  const wake = useRef<(immediate?: boolean) => void>(null);
  const readDraft = useEffectEvent((scope: string) => getDraft(scope));
  const accept = useEffectEvent((remote: SyncedComposerDraft, sent?: DraftSyncState) => receiveDraft(remote, sent));
  const expireSession = useEffectEvent(onSessionExpired);

  function updateState(scope: string, state: DraftSyncState) {
    const previous = states.current.get(scope);
    states.current.set(scope, state);
    if (draftConflictChanged(previous, state)) setConflictVersion((current) => current + 1);
  }

  function store(scope: string, state: DraftSyncState) {
    const previous = states.current.get(scope);
    if (previous && state.revision === previous.revision && sameDraftText(state.pending, previous.pending)
      && sameDraftText(state.cleared, previous.cleared)
      && !draftConflictChanged(previous, state)) return;
    updateState(scope, state);
    try {
      const raw = JSON.stringify({ revision: state.revision, pending: state.pending, cleared: state.cleared });
      if (window.localStorage.getItem(prefix + scope) !== raw) window.localStorage.setItem(prefix + scope, raw);
    } catch {
      // The server can still save the current in-memory draft once online.
    }
  }

  function receiveDraft(remote: SyncedComposerDraft, sent?: DraftSyncState, openedFromAgent = false) {
    const { scope, content } = remote;
    if (!isSyncableDraftScope(scope)) return false;
    const draft = getDraft(scope);
    const current = states.current.get(scope) ?? EMPTY_DRAFT_SYNC;
    const locked = draft.attempt || draft.sending;
    if (locked && !sent) return false;
    // An explicit save to this composer supersedes an earlier local clear.
    const state = openedFromAgent && current.pending === null && !draftText(draft) && remote.revision > current.revision
      ? { revision: current.revision } : current;
    const next = sent ? acknowledgeDraft(state, sent, remote) : reconcileDraft(state, remote);
    if (next === state) return false;
    if (next.pending === undefined && !sameDraftText(draftText(draft), content)) {
      // Keep file captions with their local attachments until the files are removed or sent.
      if (locked || draft.attachments.length) return false;
      applyText(scope, content);
    }
    store(scope, next);
    return next.pending === null && next.revision > current.revision;
  }

  useEffect(() => {
    const request = new AbortController();
    let timer: number | undefined;
    let needsPull = true;
    let busy = false;
    let wakeAgain = false;

    async function sync() {
      if (request.signal.aborted || !navigator.onLine || document.hidden) return;
      if (busy) {
        wakeAgain = true;
        return;
      }
      busy = true;
      try {
        if (needsPull) {
          needsPull = false;
          const { drafts } = await api.composerDrafts(AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
          if (request.signal.aborted) return;
          for (const draft of drafts) if (accept(draft)) wakeAgain = true;
        }
        for (const [scope, state] of [...states.current]) {
          if (request.signal.aborted) return;
          if (state.pending === undefined || state.conflict || state !== states.current.get(scope)) continue;
          const draft = readDraft(scope);
          if (draft.attempt || draft.sending) continue;
          try {
            const result = await api.saveComposerDraft(scope, state.revision, state.pending,
              AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
            if (!request.signal.aborted && accept(result.draft, result.conflict ? undefined : state)) wakeAgain = true;
          } catch (error) {
            if (error instanceof ApiError && (error.status === 400 || error.status === 404)) continue;
            throw error;
          }
        }
      } catch (error) {
        if (!request.signal.aborted && error instanceof ApiError && error.status === 401) expireSession();
        needsPull = true;
      } finally {
        busy = false;
        if (wakeAgain) {
          wakeAgain = false;
          scheduleSave();
        }
      }
    }

    function scheduleSave(immediate = false) {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void sync(), immediate ? 0 : SAVE_DELAY);
    }

    function refresh() {
      if (document.hidden) return;
      needsPull = true;
      void sync();
    }

    function readOtherTab(event: StorageEvent) {
      if (!event.key?.startsWith(prefix)) return;
      const scope = event.key.slice(prefix.length);
      if (!isSyncableDraftScope(scope)) return;
      try {
        if (event.storageArea !== window.localStorage) return;
        const next = readState(scope, window.localStorage.getItem(event.key));
        const previous = states.current.get(scope);
        if (!next || previous && (next.revision < previous.revision || next.revision === previous.revision
          && sameDraftText(next.pending, previous.pending) && sameDraftText(next.cleared, previous.cleared))) return;
        updateState(scope, next);
        scheduleSave();
      } catch {
        // A later focus or poll will try the server again.
      }
    }

    wake.current = scheduleSave;
    const stopPoll = startPeriodicPoll(refresh, () => nextPollDelay(POLL_INTERVAL));
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("storage", readOtherTab);
    document.addEventListener("visibilitychange", refresh);
    refresh();

    return () => {
      request.abort();
      wake.current = null;
      window.clearTimeout(timer);
      stopPoll();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("storage", readOtherTab);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [prefix]);

  function onDraftChange(scope: string, before: Draft, after: Draft) {
    const content = draftText(after);
    const previous = draftText(before);
    if (sameDraftText(previous, content) || !isSyncableDraftScope(scope)) return;
    const state = states.current.get(scope) ?? EMPTY_DRAFT_SYNC;
    if (state.conflict && sameDraftText(content, state.conflict.content)) store(scope, { revision: state.conflict.revision });
    else if (content === null && state.conflict) {
      applyText(scope, state.conflict.content);
      store(scope, { revision: state.conflict.revision });
    } else store(scope, { ...state, pending: content, cleared: content === null ? previous ?? undefined : undefined });
    wake.current?.(content === null);
  }

  function resolveDraft(scope: string, useOtherDevice: boolean) {
    const state = states.current.get(scope);
    const draft = getDraft(scope);
    if (!state?.conflict || draft.sending || draft.attempt) return;
    const { revision, content } = state.conflict;
    if (useOtherDevice) {
      applyText(scope, content);
      store(scope, { revision });
    } else {
      store(scope, { revision, pending: draftText(draft) });
      wake.current?.();
    }
  }

  function syncState(scope: string) {
    return states.current.get(scope);
  }

  function acceptAgentThreadDraft(draft: SyncedComposerDraft) {
    receiveDraft(draft, undefined, true);
  }

  return { onDraftChange, resolveDraft, syncState, acceptAgentThreadDraft };
}
