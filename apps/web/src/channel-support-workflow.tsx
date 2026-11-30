import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChannelSupportCase, ChannelSupportWorkflowSnapshot, ChatChannel,
} from "@eldstad/protocol";
import { ApiError, messageForError, request } from "./api";
import { ChannelWorkflowDialog } from "./channel-workflow-dialog";
import "./channel-support-workflow.css";

type CaseAction = "assign" | "resolve";
type SupportCaseState = { channelId: string; data?: ChannelSupportWorkflowSnapshot };

const caseStatus: Record<ChannelSupportCase["status"], string> = {
  open: "Open", in_progress: "In progress", resolved: "Resolved",
};
const pathForChannel = (channelId: string) => `/api/chat/channels/${encodeURIComponent(channelId)}/support-workflow`;

export function useChannelSupportCases(channel: ChatChannel | undefined, cursor: number | undefined, onSessionExpired: () => void) {
  const channelId = channel?.id;
  const [state, setState] = useState<SupportCaseState>();
  const reading = useRef<{ channelId: string; controller: AbortController }>(undefined);
  const lastView = useRef<{ channel: ChatChannel; cursor: number | undefined }>(undefined);
  const stateForChannel = state?.channelId === channelId ? state : undefined;
  const hasCases = Boolean(stateForChannel?.data?.cases.length);

  const refresh = useCallback(() => {
    if (!channelId) return;
    reading.current?.controller.abort();
    const controller = new AbortController();
    reading.current = { channelId, controller };
    void request<ChannelSupportWorkflowSnapshot>(pathForChannel(channelId), {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    }).then((data) => {
      if (!controller.signal.aborted) setState({ channelId, data });
    }, (error: unknown) => {
      if (controller.signal.aborted || !(error instanceof ApiError)) return;
      if (error.status === 401) onSessionExpired();
      else if (error.status === 403 || error.status === 404) setState({ channelId });
    });
  }, [channelId, onSessionExpired]);

  useEffect(() => {
    if (!channelId) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      if (reading.current?.channelId === channelId) reading.current.controller.abort();
    };
  }, [channelId, refresh]);

  useEffect(() => {
    const previous = lastView.current;
    lastView.current = channel ? { channel, cursor } : undefined;
    if (!channel || previous?.channel.id !== channel.id) return;
    if (previous.channel === channel && (!hasCases || previous.cursor === cursor)) return;
    // Configuration changes reload the channel metadata. Track message bursts
    // only for channels with existing cases.
    const timer = window.setTimeout(refresh, 250);
    return () => window.clearTimeout(timer);
  }, [channel, cursor, hasCases, refresh]);

  function acceptCase(supportCase: ChannelSupportCase) {
    if (reading.current?.channelId === channelId) reading.current?.controller.abort();
    setState((current) => {
      if (!current?.data || current.channelId !== channelId) return current;
      const cases = current.data.cases;
      return { channelId, data: { ...current.data, cases: cases.some(({ threadId }) => threadId === supportCase.threadId)
        ? cases.map((entry) => entry.threadId === supportCase.threadId ? supportCase : entry) : [supportCase, ...cases] } };
    });
  }

  async function transitionCase(threadId: string, action: CaseAction): Promise<void> {
    if (!channelId) throw new Error("This support case is unavailable.");
    const { supportCase } = await request<{ supportCase: ChannelSupportCase }>(
      `${pathForChannel(channelId)}/cases/${encodeURIComponent(threadId)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(10_000),
      });
    acceptCase(supportCase);
  }

  return { data: stateForChannel?.data, refresh, transitionCase };
}

export function SupportCaseStatus({ supportCase }: { supportCase: ChannelSupportCase }) {
  return <span className="support-case-status" data-status={supportCase.status}>{caseStatus[supportCase.status]}</span>;
}

export function SupportCasesDialog({ cases, channelName, onOpenThread, onClose }: {
  cases: ChannelSupportCase[]; channelName: string; onOpenThread: (threadId: string) => void; onClose: () => void;
}) {
  return <ChannelWorkflowDialog title="Support cases" channelName={channelName} onClose={onClose}>
    {cases.length ? <ul className="channel-workflow-list" aria-label="Support cases">
      {cases.map((supportCase) => <li key={supportCase.threadId}>
        <button type="button" onClick={() => onOpenThread(supportCase.threadId)}>
          <span><span className="input-hint">SUP-{supportCase.number}{supportCase.workflowLabel && ` · ${supportCase.workflowLabel}`}</span><strong>{supportCase.subject}</strong></span>
          <SupportCaseStatus supportCase={supportCase} />
        </button>
      </li>)}
    </ul> : <p className="input-hint">No support cases yet.</p>}
  </ChannelWorkflowDialog>;
}

export function SupportCaseCard({ supportCase, canManage, onTransition, onSessionExpired, onReload }: {
  supportCase: ChannelSupportCase; canManage: boolean; onTransition: (action: CaseAction) => Promise<void>;
  onSessionExpired: () => void; onReload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);

  async function transition(action: CaseAction) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await onTransition(action);
      requestAnimationFrame(() => title.current?.focus({ preventScroll: true }));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else {
        setError(messageForError(cause, "Could not update this case. Try again."));
        if (cause instanceof ApiError && cause.status === 409) onReload();
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <section className="support-case-card" aria-label={"Support case SUP-" + supportCase.number}>
    <div className="support-case-card-title">
      <h3 ref={title} tabIndex={-1}>SUP-{supportCase.number}</h3>
      <span aria-live="polite"><SupportCaseStatus supportCase={supportCase} /></span>
    </div>
    <p className="input-hint">{supportCase.workflowLabel && <>{supportCase.workflowLabel} · </>}Opened by {supportCase.requester.name}
      {supportCase.assignee && <> · Assigned to {supportCase.assignee.name}</>}</p>
    {canManage && supportCase.status !== "resolved" && <div className="channel-workflow-actions">
      <button type="button" className="secondary" disabled={busy}
        onClick={() => void transition(supportCase.status === "open" ? "assign" : "resolve")}>
        {busy ? "Updating…" : supportCase.status === "open" ? "Assign to me" : "Resolve case"}
      </button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
