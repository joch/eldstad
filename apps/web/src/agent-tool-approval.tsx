import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { AgentApprovalDraftEdits, AgentApprovalDraftField, AgentToolApproval } from "@eldstad/protocol";
import { ApiError, messageForError, type AgentApprovalDecision } from "./api";
import { ChatIcon } from "./chat-icons";
import { useTimeFormatters } from "./time-format";
import "./agent-tool-approval.css";

function showArguments(value: AgentToolApproval["arguments"]) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\u2028\u2029]/gu, (character) =>
    character.split("").map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

type ApprovalActions = {
  onDecision: (approvalId: string, decision: AgentApprovalDecision, edits?: AgentApprovalDraftEdits) => Promise<unknown>;
  onRevise: (approvalId: string, instructions: string, edits: AgentApprovalDraftEdits, signal: AbortSignal) => Promise<{ edits: AgentApprovalDraftEdits }>;
};

export function ReviewAgentAction({ approval, onDecision, onRevise, disabled = false }: {
  approval: AgentToolApproval;
  disabled?: boolean;
} & ApprovalActions) {
  const [review, setReview] = useState(false);
  const [edits, setEdits] = useState<AgentApprovalDraftEdits>({});
  return <>
    <button type="button" className="secondary" disabled={disabled} onClick={() => setReview(true)}>Review action</button>
    {review && <ApprovalDialog approval={approval} onClose={() => setReview(false)} onDecision={onDecision}
      onRevise={onRevise} edits={edits} onEdit={(changes) => setEdits((current) => ({ ...current, ...changes }))} />}
  </>;
}

function DraftField({ field, value, onChange }: {
  field: AgentApprovalDraftField;
  value: unknown;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const props = {
    id,
    value: Array.isArray(value) ? value.join("\n") : typeof value === "string" ? value : "",
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(event.target.value),
  };
  return <div className="agent-draft-field">
    <label htmlFor={id}>{field.label}</label>
    {field.kind === "recipients"
      ? <>
        <textarea {...props} rows={2} spellCheck={false} required={Boolean(field.minItems)} aria-describedby={`${id}-hint`} />
        <p className="input-hint" id={`${id}-hint`}>One address per line</p>
      </>
      : field.kind === "multiline"
        ? <textarea {...props} dir="auto" rows={6} required={Boolean(field.minLength)} minLength={field.minLength} maxLength={field.maxLength} />
        : <input {...props} type={field.format === "email" ? "email" : "text"} dir="auto"
          required={Boolean(field.minLength)} minLength={field.minLength} maxLength={field.maxLength} />}
  </div>;
}

function draftChanges(fields: AgentApprovalDraftField[], input: AgentApprovalDraftEdits) {
  const kinds = new Map(fields.map(({ key, kind }) => [key, kind]));
  return Object.fromEntries(Object.entries(input).filter(([key]) => kinds.has(key)).map(([key, value]) => [key,
    kinds.get(key) === "recipients" && typeof value === "string" ? value.split("\n").filter(Boolean) : value]));
}

function ApprovalDialog({ approval, onClose, onDecision, onRevise, edits, onEdit }: {
  approval: AgentToolApproval;
  onClose: () => void;
  edits: AgentApprovalDraftEdits;
  onEdit: (edits: AgentApprovalDraftEdits) => void;
} & ApprovalActions) {
  const title = useId();
  const parameters = useId();
  const revisionLabel = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const draftForm = useRef<HTMLFormElement>(null);
  const active = useRef(false);
  const submitting = useRef(false);
  const revisionRequest = useRef<AbortController>(null);
  const [pending, setPending] = useState<AgentApprovalDecision>();
  const [revising, setRevising] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [revisionNotice, setRevisionNotice] = useState("");
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const { dateTime } = useTimeFormatters();
  const expiry = Date.parse(approval.expiresAt);
  const fields = approval.draft?.fields;
  const lockedArguments = fields
    ? Object.fromEntries(Object.entries(approval.arguments).filter(([key]) => !fields.some((field) => field.key === key)))
    : approval.arguments;

  useEffect(() => {
    const element = dialog.current;
    active.current = true;
    element?.showModal();
    return () => {
      active.current = false;
      revisionRequest.current?.abort();
      element?.close();
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiry]);

  async function decide(decision: AgentApprovalDecision) {
    if (submitting.current || revisionRequest.current) return;
    if (expiry <= Date.now()) {
      setExpired(true);
      return;
    }
    if (decision === "approve" && draftForm.current && !draftForm.current.reportValidity()) return;
    submitting.current = true;
    setPending(decision);
    setError("");
    try {
      await onDecision(approval.id, decision, decision === "approve" && fields ? draftChanges(fields, edits) : undefined);
      if (active.current) onClose();
    } catch (cause) {
      if (active.current && !(cause instanceof ApiError && cause.status === 401)) {
        setError(messageForError(cause, "Could not record your decision. Try again."));
      }
    } finally {
      submitting.current = false;
      if (active.current) setPending(undefined);
    }
  }

  async function revise(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = instructions.trim();
    if (!fields || !request || submitting.current || revisionRequest.current || expiry <= Date.now()) return;
    if (draftForm.current && !draftForm.current.reportValidity()) return;
    const controller = new AbortController();
    revisionRequest.current = controller;
    setRevising(true);
    setError("");
    setRevisionNotice("");
    try {
      const result = await onRevise(approval.id, request, draftChanges(fields, edits), controller.signal);
      if (controller.signal.aborted || expiry <= Date.now()) return;
      onEdit(result.edits);
      setInstructions("");
      setRevisionNotice("Draft updated.");
    } catch (cause) {
      if (!controller.signal.aborted && !(cause instanceof ApiError && cause.status === 401)) {
        setError(messageForError(cause, "Could not revise your draft. Try again."));
      }
    } finally {
      revisionRequest.current = null;
      if (!controller.signal.aborted) setRevising(false);
    }
  }

  function close() {
    if (submitting.current) return;
    revisionRequest.current?.abort();
    onClose();
  }

  const locked = Boolean(pending) || revising || expired;
  return <dialog className={`members-dialog agent-approval-dialog${fields ? " agent-approval-draft-dialog" : ""}`} ref={dialog} aria-labelledby={title}
    onCancel={(event) => { event.preventDefault(); close(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="members-dialog-content">
      <header className="members-dialog-header">
        <div><h2 id={title}>Review agent action</h2>
          <p>{fields ? "Review the draft before sending." : "Approval allows one call with these exact arguments."}</p></div>
        <button type="button" className="icon-button" autoFocus aria-label="Close action review" disabled={Boolean(pending)} onClick={close}>
          <ChatIcon name="close" />
        </button>
      </header>
      <dl className="agent-approval-target">
        <dt>MCP server</dt><dd><bdi>{approval.server}</bdi></dd>
        <dt>Tool</dt><dd><code>{approval.tool}</code></dd>
      </dl>
      {fields && <>
        <form className="channel-form" ref={draftForm} onSubmit={(event) => event.preventDefault()}>
          <fieldset className="agent-draft-fields" disabled={locked} aria-label="Message draft">
            {fields.map((field) => <DraftField key={field.key} field={field}
              value={edits[field.key] ?? approval.arguments[field.key]} onChange={(value) => {
                setRevisionNotice("");
                onEdit({ [field.key]: value });
              }} />)}
          </fieldset>
        </form>
        <form className="channel-form agent-draft-revision" onSubmit={revise}>
          <label htmlFor={revisionLabel}>Ask the agent to revise</label>
          <div className="agent-draft-revision-row">
            <input id={revisionLabel} value={instructions} onChange={(event) => setInstructions(event.target.value)}
              placeholder="Make it shorter" maxLength={2000} disabled={locked} />
            <button type="submit" className="secondary" disabled={locked || !instructions.trim()}>
              {revising ? "Revising…" : "Revise draft"}
            </button>
          </div>
          <p className={revisionNotice ? "input-hint" : "sr-only"} role="status">{revising ? "Revising draft…" : revisionNotice}</p>
        </form>
      </>}
      {(!fields || Object.keys(lockedArguments).length > 0) && <div className="agent-approval-arguments">
        <h3 id={parameters}>{fields ? "Other arguments" : "Arguments"}</h3>
        <pre aria-labelledby={parameters} tabIndex={0}>{showArguments(lockedArguments)}</pre>
      </div>}
      {expired ? <p className="form-error" role="status">This request expired.</p>
        : <p className="input-hint">Expires <time dateTime={approval.expiresAt}>{dateTime.format(expiry)}</time></p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="agent-approval-actions">
        <button type="button" className="secondary" disabled={locked} onClick={() => void decide("decline")}>
          {pending === "decline" ? "Declining…" : "Decline"}
        </button>
        <button type="button" className="primary" disabled={locked} onClick={() => void decide("approve")}>
          {pending === "approve" ? "Approving…" : fields ? "Approve and send" : "Approve once"}
        </button>
      </footer>
    </div>
  </dialog>;
}
