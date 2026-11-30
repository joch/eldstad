import { useEffect, useRef, useState } from "react";
import type { AgentApprovalDraftEdits, BuiltInAgentRun } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { AgentRunControl, isAgentRunActive, type AgentRunAction } from "./agent-run-controls";
import { ReviewAgentAction } from "./agent-tool-approval";
import { ChatIcon } from "./chat-icons";

const statusText = {
  queued: "Queued",
  running: "Running",
  waiting_approval: "Awaiting approval",
  failed: "Failed",
  cancelled: "Stopped",
  skipped: "Stayed silent",
  succeeded: "Replied",
} satisfies Record<BuiltInAgentRun["status"], string>;

export function ThreadAgentRuns({ channelId, threadId, latestReply, onSessionExpired }: {
  channelId: string;
  threadId: string;
  latestReply: string;
  onSessionExpired: () => void;
}) {
  const action = useRef<AbortController>(null);
  const [runs, setRuns] = useState<BuiltInAgentRun[]>([]);
  const [pending, setPending] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    let reading = false;

    async function refresh() {
      if (controller.signal.aborted || action.current || reading) return;
      window.clearTimeout(timer);
      let delay = document.hidden ? 10_000 : 3_000;
      reading = true;
      try {
        const { runs } = await api.threadAgentRuns(channelId, threadId, controller.signal);
        if (controller.signal.aborted || action.current) return;
        setRuns(runs.filter(({ status }) => status !== "succeeded"));
        delay = runs.some(({ status }) => isAgentRunActive(status)) ? (document.hidden ? 10_000 : 1_500) : 0;
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          setRuns([]);
          if (cause.status === 401) onSessionExpired();
          controller.abort();
        }
      } finally {
        reading = false;
        if (!controller.signal.aborted && delay) timer = window.setTimeout(() => void refresh(), delay);
      }
    }

    const refreshWhileVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", refreshWhileVisible);
    window.addEventListener("online", refreshWhileVisible);
    void refresh();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      document.removeEventListener("visibilitychange", refreshWhileVisible);
      window.removeEventListener("online", refreshWhileVisible);
    };
  }, [channelId, threadId, latestReply, revision, onSessionExpired]);

  useEffect(() => () => action.current?.abort(), []);

  async function change(id: string, send: (signal: AbortSignal) => Promise<{ run: BuiltInAgentRun }>) {
    if (action.current) throw new Error("Another change is in progress.");
    const controller = new AbortController();
    action.current = controller;
    setPending(id);
    setError("");
    try {
      const { run } = await send(controller.signal);
      if (!controller.signal.aborted) setRuns((current) => current.map((item) => item.id === id ? run : item)
        .filter(({ status }) => status !== "succeeded"));
    } catch (cause) {
      if (!controller.signal.aborted && cause instanceof ApiError && cause.status === 401) onSessionExpired();
      throw cause;
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        setRevision((count) => count + 1);
      }
    }
  }

  async function update(id: string, kind: AgentRunAction) {
    try {
      await change(id, (signal) => api.updateThreadAgentRun(channelId, threadId, id, kind, signal));
    } catch (cause) {
      if (cause instanceof Error && (cause.name === "AbortError" || cause instanceof ApiError && cause.status === 401)) return;
      setError(messageForError(cause, kind === "retry" ? "Could not retry this run." : "Could not stop this run."));
    }
  }

  async function revise(runId: string, approvalId: string, instructions: string, edits: AgentApprovalDraftEdits, signal: AbortSignal) {
    try {
      return await api.reviseThreadAgentApproval(channelId, threadId, runId, approvalId, instructions, edits, signal);
    } catch (cause) {
      if (!signal.aborted && cause instanceof ApiError && cause.status === 401) onSessionExpired();
      throw cause;
    }
  }

  if (!runs.length && !error) return null;
  return <section className="thread-agent-runs" aria-label="Agent runs">
    {runs.map((run) => <div className="thread-agent-run" key={run.id}>
      <ChatIcon name="agent" />
      <div className="thread-agent-run-details" role="status">
        <strong>@{run.name}</strong><span className="thread-agent-state"> · {statusText[run.status]}</span>
        {run.error && <p>{run.error}</p>}
      </div>
      {run.canManage && run.status === "waiting_approval" && run.approval &&
        <ReviewAgentAction key={run.approval.id} approval={run.approval} disabled={pending !== undefined}
          onDecision={(approvalId, decision, edits) => change(run.id, (signal) =>
            api.decideThreadAgentApproval(channelId, threadId, run.id, approvalId, decision, signal, edits))}
          onRevise={(approvalId, instructions, edits, signal) => revise(run.id, approvalId, instructions, edits, signal)} />}
      {run.canManage && <AgentRunControl status={run.status} canRetry={run.canRetry} pending={pending === run.id}
        disabled={pending !== undefined} onAction={(kind) => void update(run.id, kind)} />}
    </div>)}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
