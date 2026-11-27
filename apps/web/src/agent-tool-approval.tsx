import { useEffect, useId, useRef, useState } from "react";
import type { AgentToolApproval } from "@eldstad/protocol";
import { ApiError, messageForError, type AgentApprovalDecision } from "./api";
import { ChatIcon } from "./chat-icons";
import { useTimeFormatters } from "./time-format";
import "./agent-tool-approval.css";

function showArguments(value: AgentToolApproval["arguments"]) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\u2028\u2029]/gu, (character) =>
    character.split("").map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

export function ReviewAgentAction({ approval, onDecision, disabled = false }: {
  approval: AgentToolApproval;
  onDecision: (approvalId: string, decision: AgentApprovalDecision) => Promise<unknown>;
  disabled?: boolean;
}) {
  const [review, setReview] = useState(false);
  return <>
    <button type="button" className="secondary" disabled={disabled} onClick={() => setReview(true)}>Review action</button>
    {review && <ApprovalDialog approval={approval} onClose={() => setReview(false)} onDecision={onDecision} />}
  </>;
}

function ApprovalDialog({ approval, onClose, onDecision }: {
  approval: AgentToolApproval;
  onClose: () => void;
  onDecision: (approvalId: string, decision: AgentApprovalDecision) => Promise<unknown>;
}) {
  const title = useId();
  const parameters = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef(false);
  const submitting = useRef(false);
  const [pending, setPending] = useState<AgentApprovalDecision>();
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const { dateTime } = useTimeFormatters();
  const expiry = Date.parse(approval.expiresAt);

  useEffect(() => {
    const element = dialog.current;
    active.current = true;
    element?.showModal();
    return () => {
      active.current = false;
      element?.close();
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiry]);

  async function decide(decision: AgentApprovalDecision) {
    if (submitting.current) return;
    if (expiry <= Date.now()) {
      setExpired(true);
      return;
    }
    submitting.current = true;
    setPending(decision);
    setError("");
    try {
      await onDecision(approval.id, decision);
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

  return <dialog className="members-dialog agent-approval-dialog" ref={dialog} aria-labelledby={title}
    onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="members-dialog-content">
      <header className="members-dialog-header">
        <div><h2 id={title}>Review agent action</h2>
          <p>Approval allows one call with these exact arguments.</p></div>
        <button type="button" className="icon-button" autoFocus aria-label="Close action review" disabled={Boolean(pending)} onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      <dl className="agent-approval-target">
        <dt>MCP server</dt><dd><bdi>{approval.server}</bdi></dd>
        <dt>Tool</dt><dd><code>{approval.tool}</code></dd>
      </dl>
      <div className="agent-approval-arguments">
        <h3 id={parameters}>Arguments</h3>
        <pre aria-labelledby={parameters} tabIndex={0}>{showArguments(approval.arguments)}</pre>
      </div>
      {expired ? <p className="form-error" role="status">This request expired.</p>
        : <p className="input-hint">Expires <time dateTime={approval.expiresAt}>{dateTime.format(expiry)}</time></p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer className="agent-approval-actions">
        <button type="button" className="secondary" disabled={Boolean(pending) || expired} onClick={() => void decide("decline")}>
          {pending === "decline" ? "Declining…" : "Decline"}
        </button>
        <button type="button" className="primary" disabled={Boolean(pending) || expired} onClick={() => void decide("approve")}>
          {pending === "approve" ? "Approving…" : "Approve once"}
        </button>
      </footer>
    </div>
  </dialog>;
}
