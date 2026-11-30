import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  ChannelAgentWorkflow, ChannelAgentWorkflowField, ChannelAgentWorkflowInput, ChannelAgentWorkflowRun,
  ChannelAgentWorkflowSnapshot, ChatChannel, StartChannelAgentWorkflowInput,
} from "@eldstad/protocol";
import { ApiError, messageForError, post, request } from "./api";
import { ChannelWorkflowDialog } from "./channel-workflow-dialog";
import { ChatIcon } from "./chat-icons";
import { OptionPicker } from "./search-channel-picker";

type WorkflowState = { channelId: string; data?: ChannelAgentWorkflowSnapshot; error?: string };
type DraftField = Omit<ChannelAgentWorkflowField, "options"> & { choices: string };
type WorkflowDraft = Omit<ChannelAgentWorkflowInput, "fields"> & { fields: DraftField[] };

const placementOptions = [
  { id: "header", label: "Action ribbon" }, { id: "menu", label: "Channel actions menu" },
] as const;
const audienceOptions = [
  { id: "members", label: "Channel members" }, { id: "managers", label: "Workflow managers only" },
] as const;
const fieldKinds = [
  { id: "short_text", label: "Short text" }, { id: "long_text", label: "Long text" }, { id: "choice", label: "Choice" },
] as const;
const fieldLimit = 10;
const choiceLimit = 12;
const choiceLength = 80;
const textLength = { short_text: 200, long_text: 2_000 };
const pathForChannel = (channelId: string) => `/api/chat/channels/${encodeURIComponent(channelId)}/workflows`;
const pathForWorkflow = (channelId: string, workflowId: string) => `${pathForChannel(channelId)}/${encodeURIComponent(workflowId)}`;

export function useChannelAgentWorkflows(channel: ChatChannel | undefined, onSessionExpired: () => void) {
  const channelId = channel?.id;
  const [state, setState] = useState<WorkflowState>();
  const reading = useRef<{ channelId: string; controller: AbortController }>(undefined);
  const previousChannel = useRef<ChatChannel>(undefined);

  const refresh = useCallback(() => {
    if (!channelId) return;
    reading.current?.controller.abort();
    const controller = new AbortController();
    reading.current = { channelId, controller };
    void request<ChannelAgentWorkflowSnapshot>(pathForChannel(channelId), {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    }).then((data) => {
      if (!controller.signal.aborted) setState({ channelId, data });
    }, (cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setState((previous) => ({
        channelId,
        data: previous?.channelId === channelId && !(cause instanceof ApiError && [403, 404].includes(cause.status))
          ? previous.data : undefined,
        error: "Could not load workflows.",
      }));
    });
  }, [channelId, onSessionExpired]);

  useEffect(() => {
    if (!channelId) return;
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      if (reading.current?.channelId === channelId) reading.current.controller.abort();
    };
  }, [channelId, refresh]);

  useEffect(() => {
    const previous = previousChannel.current;
    previousChannel.current = channel;
    if (channel && previous?.id === channel.id && previous !== channel) refresh();
  }, [channel, refresh]);

  async function saveWorkflow(input: ChannelAgentWorkflowInput, workflowId?: string) {
    if (!channelId) throw new Error("This workflow is unavailable.");
    const data = await request<ChannelAgentWorkflowSnapshot>(
      workflowId ? pathForWorkflow(channelId, workflowId) : pathForChannel(channelId), {
        method: workflowId ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
        signal: AbortSignal.timeout(10_000),
      });
    if (reading.current?.channelId === channelId) reading.current.controller.abort();
    setState((current) => current?.channelId === channelId ? { channelId, data } : current);
  }

  function startWorkflow(workflowId: string, input: StartChannelAgentWorkflowInput) {
    if (!channelId) throw new Error("This workflow is unavailable.");
    return post<ChannelAgentWorkflowRun>(`${pathForWorkflow(channelId, workflowId)}/runs`, input, AbortSignal.timeout(12_000));
  }

  const view = state?.channelId === channelId ? state : undefined;
  return { data: view?.data, error: view?.error, refresh, saveWorkflow, startWorkflow };
}

export function StartChannelWorkflowDialog({ workflow, channelName, onStart, onClose, onSessionExpired }: {
  workflow: ChannelAgentWorkflow; channelName: string;
  onStart: (input: StartChannelAgentWorkflowInput) => Promise<void>;
  onClose: () => void; onSessionExpired: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const lastRequest = useRef<{ payload: string; id: string }>(undefined);
  const complete = workflow.fields.every(({ id, required }) => !required || Boolean(values[id]?.trim()));

  function changeValue(id: string, value: string) {
    setValues((current) => ({ ...current, [id]: value }));
    setError("");
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!complete || submitting.current) return;
    const submitted: Record<string, string> = {};
    for (const { id } of workflow.fields) {
      const answer = values[id]?.trim();
      if (answer) submitted[id] = answer;
    }
    const payload = JSON.stringify(submitted);
    if (lastRequest.current?.payload !== payload) lastRequest.current = { payload, id: crypto.randomUUID() };

    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onStart({ idempotencyKey: lastRequest.current.id, values: submitted });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not run the workflow. Try again."));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return <ChannelWorkflowDialog title={workflow.label} channelName={channelName} busy={busy} onClose={onClose}>
    <p className="input-hint">{workflow.fields.length > 0
      ? `This starts @${workflow.agentName} in a new thread. Your answers will be visible in #${channelName}.`
      : `@${workflow.agentName} will run this workflow in a new thread in #${channelName}.`}</p>
    <form className="channel-workflow-form" onSubmit={(event) => void start(event)}>
      {workflow.fields.map((field) => {
        const value = values[field.id] ?? "";
        const label = field.required ? field.label : `${field.label} (optional)`;
        if (field.kind === "choice") {
          const options = [{ id: "", label: "Select an option" }, ...(field.options ?? []).map((choice) => ({ id: choice, label: choice }))];
          return <OptionPicker key={field.id} label={label} options={options} value={value} disabled={busy} stacked floating
            onChange={(answer) => changeValue(field.id, answer)} />;
        }
        return <label key={field.id}>{label}{field.kind === "short_text"
          ? <input value={value} maxLength={textLength.short_text} required={field.required} disabled={busy}
            onChange={(event) => changeValue(field.id, event.currentTarget.value)} />
          : <textarea value={value} maxLength={textLength.long_text} rows={4} required={field.required} disabled={busy}
            onChange={(event) => changeValue(field.id, event.currentTarget.value)} />}</label>;
      })}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="channel-workflow-actions">
        <button type="submit" className="primary" disabled={busy || !complete}>{busy ? "Starting…" : "Run workflow"}</button>
      </div>
    </form>
  </ChannelWorkflowDialog>;
}

function initialDraft(workflow: ChannelAgentWorkflow | undefined, agentId: string): WorkflowDraft {
  if (!workflow) return { agentId, label: "", prompt: "", placement: "header", audience: "members", fields: [], enabled: true };
  return {
    agentId: workflow.agentId, label: workflow.label, prompt: workflow.prompt ?? "", placement: workflow.placement,
    audience: workflow.audience, enabled: workflow.enabled,
    fields: workflow.fields.map(({ id, label, kind, required, options }) => ({ id, label, kind, required, choices: options?.join("\n") ?? "" })),
  };
}

function editableField({ id, label, kind, required, choices }: DraftField): ChannelAgentWorkflowField {
  return { id, label: label.trim(), kind, required,
    ...(kind === "choice" ? { options: choices.split("\n").map((choice) => choice.trim()).filter(Boolean) } : {}) };
}

function WorkflowEditor({ workflow, availableAgents, channelName, onSave, onSaved, onBack, onClose, onSessionExpired }: {
  workflow?: ChannelAgentWorkflow; availableAgents: ChannelAgentWorkflowSnapshot["availableAgents"]; channelName: string;
  onSave: (input: ChannelAgentWorkflowInput, id?: string) => Promise<void>;
  onSaved: (enabled: boolean) => void; onBack: () => void; onClose: () => void; onSessionExpired: () => void;
}) {
  const [draft, setDraft] = useState(() => initialDraft(workflow, availableAgents[0]?.id ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saving = useRef(false);
  const activeAgent = availableAgents.some(({ id }) => id === draft.agentId);
  const agentOptions = availableAgents.map(({ id, name }) => ({ id, label: `@${name}` }));
  if (workflow && !availableAgents.some(({ id }) => id === workflow.agentId)) {
    agentOptions.unshift({ id: workflow.agentId, label: `@${workflow.agentName} (unavailable)` });
  }
  const canSave = Boolean(draft.label.trim() && draft.prompt.trim() && (activeAgent || (!draft.enabled && draft.agentId === workflow?.agentId)));

  function change(patch: Partial<WorkflowDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setError("");
  }

  function changeField(id: string, patch: Partial<DraftField>) {
    setDraft((current) => ({ ...current, fields: current.fields.map((field) => field.id === id ? { ...field, ...patch } : field) }));
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || saving.current) return;
    const fields = draft.fields.map(editableField);
    for (const field of fields) {
      if (!field.label) { setError("Enter a label for every form field."); return; }
      if (field.kind === "choice") {
        const options = field.options ?? [];
        if (!options.length || options.length > choiceLimit || options.some((choice) => choice.length > choiceLength)
          || new Set(options).size !== options.length) {
          setError(`Enter up to ${choiceLimit} distinct options for “${field.label}”, with up to ${choiceLength} characters each.`);
          return;
        }
      }
    }

    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await onSave({ ...draft, label: draft.label.trim(), prompt: draft.prompt.trim(), fields }, workflow?.id);
      onSaved(draft.enabled);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save the workflow. Try again."));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <ChannelWorkflowDialog title={workflow ? "Edit workflow" : "New workflow"} channelName={channelName}
    busy={busy} wide onClose={onClose}>
    <form className="channel-workflow-form" onSubmit={(event) => void save(event)}>
      <div className="channel-workflow-columns">
        <label>Button label<input value={draft.label} maxLength={44} required disabled={busy}
          onChange={(event) => change({ label: event.currentTarget.value })} /></label>
        <OptionPicker label="Channel agent" options={agentOptions} value={draft.agentId} disabled={busy} stacked floating
          onChange={(agentId) => change({ agentId })} />
      </div>
      <label>Button prompt<textarea value={draft.prompt} rows={4} maxLength={4_000} required disabled={busy}
        onChange={(event) => change({ prompt: event.currentTarget.value })} /></label>
      <p className="input-hint channel-workflow-field-hint">The agent receives this prompt with the submitted answers.</p>
      <div className="channel-workflow-columns">
        <OptionPicker label="Show it in" options={placementOptions} value={draft.placement} disabled={busy} stacked floating
          onChange={(placement) => change({ placement })} />
        <OptionPicker label="Who can start" options={audienceOptions} value={draft.audience} disabled={busy} stacked floating
          onChange={(audience) => change({ audience })} />
      </div>
      <fieldset className="channel-workflow-fields">
        <legend>Form fields</legend>
        <div className="channel-workflow-field-list">
          {draft.fields.map((field, index) => <fieldset className="channel-workflow-field" key={field.id}>
            <legend>Field {index + 1}</legend>
            <div className="channel-workflow-field-heading">
              <label>Field label<input value={field.label} maxLength={64} required disabled={busy}
                onChange={(event) => changeField(field.id, { label: event.currentTarget.value })} /></label>
              <button type="button" className="icon-button" aria-label={`Remove field ${index + 1}`} disabled={busy}
                onClick={() => change({ fields: draft.fields.filter(({ id }) => id !== field.id) })}><ChatIcon name="close" /></button>
            </div>
            <OptionPicker label="Field type" options={fieldKinds} value={field.kind} disabled={busy} stacked floating
              onChange={(kind) => changeField(field.id, { kind })} />
            {field.kind === "choice" && <label>Options, one per line<textarea value={field.choices} rows={3}
              maxLength={choiceLimit * (choiceLength + 1)} required disabled={busy}
              onChange={(event) => changeField(field.id, { choices: event.currentTarget.value })} /></label>}
            <label className="channel-workflow-check"><input type="checkbox" checked={field.required} disabled={busy}
              onChange={(event) => changeField(field.id, { required: event.currentTarget.checked })} /> Required</label>
          </fieldset>)}
          <div className="channel-workflow-actions">
            <button type="button" className="secondary" disabled={busy || draft.fields.length >= fieldLimit}
              onClick={() => change({ fields: [...draft.fields, {
                id: crypto.randomUUID(), label: "", kind: "short_text", required: true, choices: "",
              }] })}>Add field</button>
          </div>
        </div>
      </fieldset>
      <label className="channel-workflow-check"><input type="checkbox" checked={draft.enabled} disabled={busy}
        onChange={(event) => change({ enabled: event.currentTarget.checked })} /> Enable workflow</label>
      {!activeAgent && draft.enabled && <p className="input-hint">Choose an available agent or pause this workflow.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="channel-workflow-actions">
        <button className="primary" type="submit" disabled={busy || !canSave}>{busy ? "Saving…" : draft.enabled ? "Publish workflow" : "Save paused workflow"}</button>
        <button className="text-button" type="button" disabled={busy} onClick={onBack}>All workflows</button>
      </div>
    </form>
  </ChannelWorkflowDialog>;
}

export function ChannelWorkflowManager({ snapshot, channelName, onSave, onOpenAgents, onClose, onSessionExpired }: {
  snapshot: ChannelAgentWorkflowSnapshot; channelName: string;
  onSave: (input: ChannelAgentWorkflowInput, workflowId?: string) => Promise<void>;
  onOpenAgents: () => void; onClose: () => void; onSessionExpired: () => void;
}) {
  const [editor, setEditor] = useState<{ id?: string }>();
  const [notice, setNotice] = useState("");
  const edited = editor?.id ? snapshot.workflows.find(({ id }) => id === editor.id) : undefined;

  if (editor && (!editor.id || edited?.canManage)) {
    return <WorkflowEditor key={edited?.id ?? "new-workflow"} workflow={edited} availableAgents={snapshot.availableAgents}
      channelName={channelName} onSave={onSave} onClose={onClose} onBack={() => setEditor(undefined)}
      onSessionExpired={onSessionExpired} onSaved={(enabled) => {
        setNotice(enabled ? "Workflow published." : "Workflow saved and paused.");
        setEditor(undefined);
      }} />;
  }

  return <ChannelWorkflowDialog title="Workflows" channelName={channelName} onClose={onClose}>
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {snapshot.workflows.length > 0 ? <ul className="channel-workflow-list" aria-label="Workflows">
      {snapshot.workflows.map(({ id, canManage, label, agentName, placement, enabled }) => <li key={id}>
        <button type="button" disabled={!canManage} aria-label={`Edit ${label}`} onClick={() => {
          setNotice("");
          setEditor({ id });
        }}>
          <span><strong>{label}</strong><span className="input-hint">
            @{agentName} · {placement === "header" ? "Action ribbon" : "Channel actions menu"}
          </span></span>
          <span className="channel-workflow-status">{enabled ? "Published" : "Paused"}</span>
        </button>
      </li>)}
    </ul> : <p className="input-hint">No workflows yet.</p>}
    {!snapshot.availableAgents.length && <p className="input-hint">Assign an enabled agent to this channel to create a workflow.</p>}
    <div className="channel-workflow-actions">
      {snapshot.availableAgents.length
        ? <button type="button" className="primary" onClick={() => { setNotice(""); setEditor({}); }}>New workflow</button>
        : <button type="button" className="secondary" onClick={onOpenAgents}>Open agent settings</button>}
    </div>
  </ChannelWorkflowDialog>;
}
