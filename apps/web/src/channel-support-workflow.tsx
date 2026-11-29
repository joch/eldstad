import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type {
  ChannelSupportCase, ChannelSupportCaseImpact, ChannelSupportWorkflow, ChannelSupportWorkflowInput,
  ChannelSupportWorkflowSnapshot, ChatChannel, CreateChannelSupportCaseInput,
} from "@eldstad/protocol";
import { ApiError, messageForError, post, request } from "./api";
import { ChatIcon } from "./chat-icons";
import { OptionPicker } from "./search-channel-picker";
import "./channel-support-workflow.css";

type CaseAction = "assign" | "resolve";
type IntakeDetails = Omit<CreateChannelSupportCaseInput, "idempotencyKey" | "workflowId">;
type ChannelWorkflowState = { channelId: string; data?: ChannelSupportWorkflowSnapshot; error?: string };

const caseStatus: Record<ChannelSupportCase["status"], string> = {
  open: "Open", in_progress: "In progress", resolved: "Resolved",
};
const impactLabels: Record<ChannelSupportCaseImpact, string> = {
  individual: "One person affected", team: "Team blocked", service: "Service unavailable",
};
const impactOptions = [
  { id: "", label: "Select impact" },
  ...Object.entries(impactLabels).map(([id, label]) => ({ id: id as ChannelSupportCaseImpact, label })),
] as const;
const pathForChannel = (channelId: string) => `/api/chat/channels/${encodeURIComponent(channelId)}/support-workflow`;

export function useChannelSupportWorkflow(channel: ChatChannel | undefined, cursor: number | undefined, onSessionExpired: () => void) {
  const channelId = channel?.id;
  const [state, setState] = useState<ChannelWorkflowState>();
  const reading = useRef<{ channelId: string; controller: AbortController }>(undefined);
  const lastView = useRef<{ channel: ChatChannel; cursor: number | undefined }>(undefined);
  const stateForChannel = state?.channelId === channelId ? state : undefined;
  const hasWorkflow = Boolean(stateForChannel?.data?.workflows.length || stateForChannel?.data?.cases.length);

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
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setState((previous) => ({
        channelId,
        data: previous?.channelId === channelId && !(error instanceof ApiError && [403, 404].includes(error.status))
          ? previous?.data : undefined,
        error: "Could not load the support workflow.",
      }));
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
    if (previous.channel === channel && (!hasWorkflow || previous.cursor === cursor)) return;
    // Configuration changes reload the channel metadata. Track message bursts
    // only for channels with a workflow or existing cases.
    const timer = window.setTimeout(refresh, 250);
    return () => window.clearTimeout(timer);
  }, [channel, cursor, hasWorkflow, refresh]);

  async function saveWorkflow(input: ChannelSupportWorkflowInput, workflowId?: string): Promise<void> {
    if (!channelId) throw new Error("This workflow is unavailable.");
    const path = pathForChannel(channelId);
    const data = await request<ChannelSupportWorkflowSnapshot>(workflowId ? `${path}/${encodeURIComponent(workflowId)}` : path, {
      method: workflowId ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
      signal: AbortSignal.timeout(10_000),
    });
    if (reading.current?.channelId === channelId) reading.current.controller.abort();
    setState((current) => current?.channelId === channelId ? { channelId, data } : current);
  }

  function acceptCase(supportCase: ChannelSupportCase) {
    if (reading.current?.channelId === channelId) reading.current?.controller.abort();
    setState((current) => {
      if (!current?.data || current.channelId !== channelId) return current;
      const cases = current.data.cases;
      return { channelId, data: { ...current.data, cases: cases.some(({ threadId }) => threadId === supportCase.threadId)
        ? cases.map((entry) => entry.threadId === supportCase.threadId ? supportCase : entry) : [supportCase, ...cases] } };
    });
  }

  async function openCase(input: CreateChannelSupportCaseInput): Promise<ChannelSupportCase> {
    if (!channelId) throw new Error("This workflow is unavailable.");
    const { supportCase } = await post<{ supportCase: ChannelSupportCase }>(
      `${pathForChannel(channelId)}/cases`, input, AbortSignal.timeout(12_000));
    acceptCase(supportCase);
    return supportCase;
  }

  async function transitionCase(threadId: string, action: CaseAction): Promise<void> {
    if (!channelId) throw new Error("This workflow is unavailable.");
    const { supportCase } = await request<{ supportCase: ChannelSupportCase }>(
      `${pathForChannel(channelId)}/cases/${encodeURIComponent(threadId)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(10_000),
      });
    acceptCase(supportCase);
  }

  return { data: stateForChannel?.data, error: stateForChannel?.error, refresh, openCase, saveWorkflow, transitionCase };
}

export function ChannelSupportDialog({ title, channelName, busy, onClose, children }: {
  title: string; channelName: string; busy?: boolean; onClose: () => void; children: ReactNode;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog className="channel-details-dialog support-workflow-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
    <div className="channel-details-sheet">
      <header className="channel-details-header">
        <span className="channel-details-mark"><ChatIcon name="agent" /></span>
        <div><h2 id={titleId}>{title}</h2><p>#{channelName}</p></div>
        <button type="button" className="icon-button" aria-label="Close support workflow" disabled={busy} onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      <div className="support-workflow-panel">{children}</div>
    </div>
  </dialog>;
}

const emptyDetails = { subject: "", description: "", impact: "" as ChannelSupportCaseImpact | "" };

function CaseIntake({ workflow, initial = emptyDetails, preview, busy, onSubmit }: {
  workflow: Pick<ChannelSupportWorkflowInput, "askImpact">;
  initial?: typeof emptyDetails;
  preview?: boolean;
  busy?: boolean;
  onSubmit: (input: IntakeDetails) => void;
}) {
  const [details, setDetails] = useState(initial);
  const complete = Boolean(details.subject.trim() && details.description.trim() && (!workflow.askImpact || details.impact));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!complete || busy) return;
    onSubmit({ subject: details.subject.trim(), description: details.description.trim(),
      ...(workflow.askImpact && details.impact ? { impact: details.impact } : {}) });
  }

  return <form className="support-workflow-form" onSubmit={submit}>
    <label>Subject<input value={details.subject} maxLength={100} required autoFocus={!preview} disabled={busy}
      onChange={(event) => setDetails({ ...details, subject: event.currentTarget.value })} /></label>
    <label>Description<textarea value={details.description} rows={4} maxLength={2_000} required disabled={busy}
      onChange={(event) => setDetails({ ...details, description: event.currentTarget.value })} /></label>
    {workflow.askImpact && <div className="support-workflow-impact">
      <OptionPicker label="Impact" options={impactOptions} value={details.impact} stacked disabled={busy}
        onChange={(impact) => setDetails({ ...details, impact })} />
    </div>}
    <div className="support-workflow-actions"><button type="submit" className="primary" disabled={!complete || busy}>
      {busy ? "Opening case…" : preview ? "Preview case" : "Submit case"}
    </button></div>
  </form>;
}

export function OpenSupportCaseDialog({ workflow, channelName, onClose, onSubmit, onSessionExpired }: {
  workflow: ChannelSupportWorkflow; channelName: string; onClose: () => void;
  onSubmit: (input: CreateChannelSupportCaseInput) => Promise<void>; onSessionExpired: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestKey = useRef<{ key: string; value: string }>(undefined);
  const running = useRef(false);

  async function submit(input: IntakeDetails) {
    if (running.current) return;
    const key = JSON.stringify(input);
    if (requestKey.current?.key !== key) requestKey.current = { key, value: crypto.randomUUID() };
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await onSubmit({ ...input, workflowId: workflow.id, idempotencyKey: requestKey.current.value });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not open the support case. Try again."));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <ChannelSupportDialog title={workflow.label} channelName={channelName} busy={busy} onClose={onClose}>
    <p className="input-hint">@{workflow.agentName} opens a thread in this channel for your case.</p>
    {error && <p role="alert" className="form-error">{error}</p>}
    <CaseIntake workflow={workflow} busy={busy} onSubmit={(input) => void submit(input)} />
  </ChannelSupportDialog>;
}

function SupportWorkflowEditor({ workflow, availableAgents, channelName, onSave, onSaved, onBack, onClose, onSessionExpired }: {
  workflow?: ChannelSupportWorkflow; availableAgents: ChannelSupportWorkflowSnapshot["availableAgents"]; channelName: string;
  onSave: (input: ChannelSupportWorkflowInput, workflowId?: string) => Promise<void>;
  onSaved: (enabled: boolean) => void; onBack: () => void; onClose: () => void; onSessionExpired: () => void;
}) {
  const [draft, setDraft] = useState<ChannelSupportWorkflowInput>(() => workflow
    ? { agentId: workflow.agentId, label: workflow.label, placement: workflow.placement,
      audience: workflow.audience, askImpact: workflow.askImpact, enabled: workflow.enabled }
    : { agentId: availableAgents[0]?.id ?? "", label: "Open support case", placement: "header",
      audience: "members", askImpact: true, enabled: true });
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(false);
  const [testCase, setTestCase] = useState<IntakeDetails>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const agent = availableAgents.find(({ id }) => id === draft.agentId);
  const formReady = Boolean(agent && draft.label.trim());

  function change(update: Partial<ChannelSupportWorkflowInput>) {
    setDraft((current) => ({ ...current, ...update }));
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current || !formReady) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await onSave({ ...draft, label: draft.label.trim() }, workflow?.id);
      onSaved(draft.enabled);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save the support workflow. Try again."));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <ChannelSupportDialog title={preview ? "Support workflow preview" : workflow ? "Edit workflow" : "New workflow"}
    channelName={channelName} busy={busy} onClose={onClose}>
    {preview ? <>
      <div className="support-workflow-preview">
        <p>{draft.enabled ? `“${draft.label.trim()}” · ${draft.placement === "header" ? "Action ribbon" : "Channel actions menu"}`
          : "This workflow is paused."}</p>
        {draft.enabled && <p className="input-hint">{draft.audience === "members" ? "Channel members can start this workflow."
          : "Workflow managers can start this workflow."} Preview cases stay here.</p>}
      </div>
      {draft.enabled && (testCase ? <div className="support-workflow-preview">
        <span className="support-case-status" data-status="open">Open</span>
        <strong>{testCase.subject}</strong>
        <p>{testCase.description}</p>
        {testCase.impact && <p className="input-hint">{impactLabels[testCase.impact]}</p>}
      </div> : <CaseIntake workflow={draft} preview initial={{ subject: "CSV export fails", description: "We can’t export the latest report.", impact: "team" }}
        onSubmit={setTestCase} />)}
      <div className="support-workflow-actions"><button type="button" className="secondary" onClick={() => setPreview(false)}>Back to setup</button></div>
    </> : <>
      <form className="support-workflow-form" onSubmit={(event) => void save(event)}>
        <label>Channel agent<select value={draft.agentId} required disabled={busy} onChange={(event) => change({ agentId: event.currentTarget.value })}>
          <option value="">Select an agent</option>
          {!agent && workflow?.agentId === draft.agentId &&
            <option value={workflow.agentId} disabled>@{workflow.agentName} (unavailable)</option>}
          {availableAgents.map(({ id, name }) => <option key={id} value={id}>@{name}</option>)}
        </select></label>
        <label>Button label<input value={draft.label} maxLength={44} required disabled={busy}
          onChange={(event) => change({ label: event.currentTarget.value })} /></label>
        <div className="support-workflow-fields">
          <label>Show it in<select value={draft.placement} disabled={busy}
            onChange={(event) => change({ placement: event.currentTarget.value as ChannelSupportWorkflowInput["placement"] })}>
            <option value="header">Action ribbon</option><option value="menu">Channel actions menu</option>
          </select></label>
          <label>Who can start<select value={draft.audience} disabled={busy}
            onChange={(event) => change({ audience: event.currentTarget.value as ChannelSupportWorkflowInput["audience"] })}>
            <option value="members">Channel members</option><option value="managers">Workflow managers only</option>
          </select></label>
        </div>
        <label className="support-workflow-check"><input type="checkbox" checked={draft.askImpact} disabled={busy}
          onChange={(event) => change({ askImpact: event.currentTarget.checked })} /> Ask for impact</label>
        <label className="support-workflow-check"><input type="checkbox" checked={draft.enabled} disabled={busy}
          onChange={(event) => change({ enabled: event.currentTarget.checked })} /> Allow new cases</label>
        <p className="input-hint">The form collects a subject and description. Each submission starts a case thread in this channel.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="support-workflow-actions">
          <button className="primary" type="submit" disabled={!formReady || busy}>{busy ? "Saving…" : draft.enabled ? "Publish workflow" : "Save workflow"}</button>
          <button className="secondary" type="button" disabled={!formReady || busy} onClick={() => { setTestCase(undefined); setPreview(true); }}>Test workflow</button>
          <button type="button" className="text-button" disabled={busy} onClick={onBack}>All workflows</button>
        </div>
      </form>
    </>}
  </ChannelSupportDialog>;
}

export function SupportWorkflowManager({ snapshot, channelName, onSave, onOpenAgents, onClose, onSessionExpired }: {
  snapshot: ChannelSupportWorkflowSnapshot; channelName: string;
  onSave: (input: ChannelSupportWorkflowInput, workflowId?: string) => Promise<void>;
  onOpenAgents: () => void; onClose: () => void; onSessionExpired: () => void;
}) {
  const [editor, setEditor] = useState<{ workflowId?: string }>();
  const [notice, setNotice] = useState("");
  const workflow = editor?.workflowId ? snapshot.workflows.find(({ id }) => id === editor.workflowId) : undefined;

  if (editor && (!editor.workflowId || (workflow && (workflow.canManage ?? snapshot.canManage)))) {
    return <SupportWorkflowEditor key={workflow?.id ?? "new-workflow"} workflow={workflow}
      channelName={channelName} availableAgents={snapshot.availableAgents} onSave={onSave} onClose={onClose}
      onBack={() => setEditor(undefined)} onSessionExpired={onSessionExpired} onSaved={(enabled) => {
        setNotice(enabled ? "Workflow published." : "Workflow saved and paused.");
        setEditor(undefined);
      }} />;
  }

  return <ChannelSupportDialog title="Support workflows" channelName={channelName} onClose={onClose}>
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {snapshot.workflows.length ? <ul className="support-case-list" aria-label="Support workflows">
      {snapshot.workflows.map((entry) => <li key={entry.id}>
        <button type="button" aria-label={`Edit ${entry.label}`} disabled={!(entry.canManage ?? snapshot.canManage)} onClick={() => {
          setNotice("");
          setEditor({ workflowId: entry.id });
        }}>
          <span><strong>{entry.label}</strong><span className="input-hint">
            @{entry.agentName} · {entry.placement === "header" ? "Action ribbon" : "Channel actions menu"}
          </span></span>
          <span className="support-case-status">{entry.enabled ? "Published" : "Paused"}</span>
        </button>
      </li>)}
    </ul> : <p className="input-hint">No support workflows yet.</p>}
    <div className="support-workflow-actions">
      {snapshot.availableAgents.length > 0
        ? <button type="button" className="primary" onClick={() => { setNotice(""); setEditor({}); }}>New workflow</button>
        : <button type="button" className="secondary" onClick={onOpenAgents}>Open agent settings</button>}
    </div>
    {!snapshot.availableAgents.length && <p className="input-hint">Assign an enabled agent to create a workflow.</p>}
  </ChannelSupportDialog>;
}

export function SupportCaseStatus({ supportCase }: { supportCase: ChannelSupportCase }) {
  return <span className="support-case-status" data-status={supportCase.status}>{caseStatus[supportCase.status]}</span>;
}

export function SupportCasesDialog({ cases, channelName, onOpenThread, onClose }: {
  cases: ChannelSupportCase[]; channelName: string; onOpenThread: (threadId: string) => void; onClose: () => void;
}) {
  return <ChannelSupportDialog title="Support cases" channelName={channelName} onClose={onClose}>
    {cases.length ? <ul className="support-case-list" aria-label="Support cases">
      {cases.map((supportCase) => <li key={supportCase.threadId}>
        <button type="button" onClick={() => onOpenThread(supportCase.threadId)}>
          <span><span className="input-hint">SUP-{supportCase.number}{supportCase.workflowLabel && ` · ${supportCase.workflowLabel}`}</span><strong>{supportCase.subject}</strong></span>
          <SupportCaseStatus supportCase={supportCase} />
        </button>
      </li>)}
    </ul> : <p className="input-hint">No support cases yet.</p>}
  </ChannelSupportDialog>;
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
    {canManage && supportCase.status !== "resolved" && <div className="support-workflow-actions">
      <button type="button" className="secondary" disabled={busy}
        onClick={() => void transition(supportCase.status === "open" ? "assign" : "resolve")}>
        {busy ? "Updating…" : supportCase.status === "open" ? "Assign to me" : "Resolve case"}
      </button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
