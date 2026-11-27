import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentApprovalDraftEdits, PersonalAgentOrigin, PersonalAgentResponse, PersonalAgentRun, PersonalAgentWritingDraft } from "@eldstad/protocol";
import { api, ApiError, type AgentApprovalDecision } from "./api";
import type { AgentRunAction } from "./agent-run-controls";
import { usePersonalAgentWritingDrafts } from "./personal-agent-writing-draft";

export const defaultPersonalAgentName = "Agent";

export function agentRunPending(run: PersonalAgentRun) {
  return run.status === "queued" || run.status === "running";
}

export function sameAgentOrigin(left: PersonalAgentOrigin | undefined, right: PersonalAgentOrigin | undefined) {
  return left !== undefined && right !== undefined && left.kind === right.kind && left.channelId === right.channelId
    && left.threadId === right.threadId && left.surface === right.surface;
}

function sortRuns(runs: PersonalAgentRun[]) {
  return [...runs].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
}

function updateRun(current: PersonalAgentResponse, { run }: { run: PersonalAgentRun }) {
  return { ...current, runs: sortRuns([...current.runs.filter(({ id }) => id !== run.id), run]) };
}

function keepNewerDrafts(runs: PersonalAgentRun[], previous: PersonalAgentRun[] | undefined) {
  const drafts = new Map(previous?.flatMap(({ writingDraft }) => writingDraft ? [[writingDraft.id, writingDraft] as const] : []));
  return sortRuns(runs.map((run) => {
    const draft = drafts.get(run.id);
    return draft && draft.revision > (run.writingDraft?.revision ?? -1) ? { ...run, writingDraft: draft } : run;
  }));
}

export function usePersonalAgent(open: boolean, onSessionExpired: () => void, focusRun?: string) {
  const [data, setData] = useState<PersonalAgentResponse>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const requests = useRef(new Set<AbortController>());
  const mutation = useRef(0);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    let timer: number | undefined;
    const visible = () => document.visibilityState === "visible";

    async function load() {
      if (controller.signal.aborted || reading) return;
      window.clearTimeout(timer);
      reading = true;
      const startedAt = mutation.current;
      let delay = open ? 12_000 : 0;
      try {
        const result = await api.personalAgent(controller.signal);
        if (result.agent && focusRun && !result.runs.some(({ id }) => id === focusRun)) {
          try {
            const { run } = await api.personalAgentRun(focusRun, controller.signal);
            result.runs.push(run);
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) throw error;
          }
        }
        if (controller.signal.aborted || startedAt !== mutation.current) return;
        setData((current) => ({ ...result, runs: keepNewerDrafts(result.runs, current?.runs) }));
        setFailed(false);
        if (result.runs.some(agentRunPending)) delay = 1_500;
        else if (result.runs.some(({ status }) => status === "waiting_approval")) delay = 12_000;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) return onSessionExpired();
        if (error instanceof ApiError && error.status === 403) setData(undefined);
        setFailed(true);
        delay = 12_000;
      } finally {
        reading = false;
        if (!controller.signal.aborted && delay && visible()) timer = window.setTimeout(() => void load(), delay);
      }
    }

    const checkVisibility = () => {
      if (visible()) void load();
      else window.clearTimeout(timer);
    };
    document.addEventListener("visibilitychange", checkVisibility);
    window.addEventListener("focus", checkVisibility);
    window.addEventListener("online", checkVisibility);
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkVisibility);
      window.removeEventListener("focus", checkVisibility);
      window.removeEventListener("online", checkVisibility);
    };
  }, [open, revision, onSessionExpired, focusRun]);

  useEffect(() => {
    const active = requests.current;
    return () => {
      for (const request of active) request.abort();
    };
  }, []);

  async function mutate<T>(execute: (signal: AbortSignal) => Promise<T>, update: (current: PersonalAgentResponse, result: T) => PersonalAgentResponse) {
    const controller = new AbortController();
    requests.current.add(controller);
    try {
      const result = await execute(controller.signal);
      controller.signal.throwIfAborted();
      mutation.current += 1;
      setData((current) => current && update(current, result));
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      throw error;
    } finally {
      requests.current.delete(controller);
      if (!controller.signal.aborted) refresh();
    }
  }

  const saveName = (name: string) => mutate((signal) => api.savePersonalAgent(name, signal),
    (current, { agent }) => ({ ...current, agent }));
  const ask = (question: string, idempotencyKey: string, origin?: PersonalAgentOrigin, draftId?: string) => mutate(
    (signal) => api.askPersonalAgent({
      question,
      idempotencyKey,
      draftId,
      ...(origin && { origin: { kind: origin.kind, channelId: origin.channelId, threadId: origin.threadId,
        surface: origin.surface, messageId: origin.messageId } }),
    }, signal),
    updateRun,
  );
  const decide = (runId: string, approvalId: string, decision: AgentApprovalDecision, edits?: AgentApprovalDraftEdits) => mutate(
    (signal) => api.decidePersonalAgentApproval(runId, approvalId, decision, signal, edits),
    updateRun,
  );
  const changeRun = (runId: string, action: AgentRunAction) => mutate(
    (signal) => api.updatePersonalAgentRun(runId, action, signal), updateRun,
  );
  async function revise(runId: string, approvalId: string, instructions: string, edits: AgentApprovalDraftEdits, signal: AbortSignal) {
    try {
      return await api.revisePersonalAgentApproval(runId, approvalId, instructions, edits, signal);
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 401) onSessionExpired();
      throw error;
    }
  }

  const editWritingDraft = (id: string, revision: number, text: string) => mutate(async (signal) => {
    try {
      return await api.editPersonalAgentWritingDraft(id, revision, text, signal);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      const { run } = await api.personalAgentRun(id, signal);
      if (!run.writingDraft) throw error;
      return { draft: run.writingDraft, conflict: true as const };
    }
  }, (current, { draft }: { draft: PersonalAgentWritingDraft }) => ({
    ...current,
    runs: current.runs.map((run) => run.id === draft.id && (run.writingDraft?.revision ?? -1) <= draft.revision
      ? { ...run, writingDraft: draft } : run),
  }));
  const saveWritingThreadDraft = (id: string, revision: number) =>
    mutate((signal) => api.savePersonalAgentThreadDraft(id, revision, signal), (current) => current);
  const writingDrafts = usePersonalAgentWritingDrafts(editWritingDraft);

  return { data, failed, refresh, saveName, ask, decide, revise, changeRun, writingDrafts, saveWritingThreadDraft };
}
