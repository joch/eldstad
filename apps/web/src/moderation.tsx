import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ModerationReport, ModerationReportInput, ModerationResolutionInput, ModerationReportsResponse } from "@eldstad/protocol";
import { moderationReasonLimit } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { OptionPicker } from "./search-channel-picker";
import { useTimeFormatters } from "./time-format";
import "./moderation.css";

type ReportTarget = ModerationReportInput["target"];
type ResolutionAction = ModerationResolutionInput["action"];

const actionLabels: Record<ResolutionAction, string> = {
  dismiss: "Dismiss report",
  resolve: "Mark resolved",
  hide_message: "Remove message",
  revoke_member: "Revoke member access",
  hide_message_and_revoke_member: "Remove message and revoke access",
};

export function ModerationReportDialog({ target, opener, onClose, onSessionExpired }: {
  target: ReportTarget; opener: HTMLElement; onClose: () => void; onSessionExpired: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController>(null);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const subject = target.kind === "message" ? "message" : "profile";

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    reasonField.current?.focus();
    return () => {
      element?.close();
      request.current?.abort();
      if (opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  useLayoutEffect(() => { if (submitted) doneButton.current?.focus(); }, [submitted]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError("");
    try {
      await api.submitModerationReport({ target, reason: reason.trim() }, controller.signal);
      if (!controller.signal.aborted) setSubmitted(true);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(messageForError(failure, "Could not send the report. Try again."));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return <dialog className="moderation-dialog" ref={dialog} aria-labelledby={`${id}-title`}
    onCancel={(event) => { event.preventDefault(); if (!request.current) onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
    {submitted ? <div className="moderation-dialog-content">
      <h2 id={`${id}-title`}>Report sent</h2>
      <p role="status">Workspace moderators can review your report.</p>
      <button type="button" className="primary" ref={doneButton} onClick={onClose}>Done</button>
    </div> : <form className="moderation-dialog-content" onSubmit={(event) => void submit(event)} aria-busy={pending}>
      <h2 id={`${id}-title`}>Report {subject}</h2>
      <p>Workspace moderators will see this {subject}, who sent the report, and the reason you provide.</p>
      <label htmlFor={`${id}-reason`}>Reason for reporting</label>
      <textarea id={`${id}-reason`} ref={reasonField} rows={4} maxLength={moderationReasonLimit} required readOnly={pending}
        value={reason} onChange={(event) => setReason(event.target.value)} />
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="delete-message-buttons">
        <button type="button" className="secondary" disabled={pending} onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" disabled={pending || !reason.trim()}>{pending ? "Sending…" : "Send report"}</button>
      </div>
    </form>}
  </dialog>;
}

type QueueStatus = "open" | "resolved";
const statusOptions: { id: QueueStatus; label: string }[] = [{ id: "open", label: "Open" }, { id: "resolved", label: "Resolved" }];

export function WorkspaceModeration({ onChanged, onPendingChange, onSessionExpired }: {
  onChanged: () => void; onPendingChange: (pending: boolean) => void; onSessionExpired: () => void;
}) {
  const [status, setStatus] = useState<QueueStatus>("open");
  const [before, setBefore] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<ModerationReportsResponse>();
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void api.moderationReports(status, before, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(messageForError(failure, "Could not load moderation reports. Try again."));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [status, before, revision, onSessionExpired]);

  function load(nextStatus: QueueStatus, nextPage?: string) {
    setPage(undefined);
    setError("");
    setNotice("");
    setLoading(true);
    setStatus(nextStatus);
    setBefore(nextPage);
    setRevision((value) => value + 1);
  }

  function changePending(value: boolean) {
    setPending(value);
    onPendingChange(value);
  }

  async function resolve(reportId: string, input: ModerationResolutionInput) {
    changePending(true);
    setNotice("");
    try {
      await api.resolveModerationReport(reportId, input);
      setPage((value) => value && { ...value, reports: value.reports.filter(({ id }) => id !== reportId) });
      setNotice("Report resolved.");
      onChanged();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      throw failure;
    } finally {
      changePending(false);
    }
  }

  return <div className="moderation-queue">
    <div className="moderation-toolbar">
      <OptionPicker label="Report status" value={status} options={statusOptions} disabled={pending}
        onChange={(value) => load(value)} />
      <button type="button" className="secondary" disabled={loading || pending} onClick={() => load(status)}>Refresh</button>
    </div>
    {loading && <p role="status">Loading reports…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="members-notice" role="status">{notice}</p>}
    {page && !page.reports.length && <p>{status === "open" ? "No open reports." : "No resolved reports."}</p>}
    {page?.reports.map((report) => <ReportCard key={report.id} report={report} disabled={pending}
      onResolve={(input) => resolve(report.id, input)} />)}
    {page?.nextCursor && <button type="button" className="secondary" disabled={pending}
      onClick={() => load(status, page.nextCursor)}>Older reports</button>}
    {before && !loading && <button type="button" className="text-button" disabled={pending}
      onClick={() => load(status)}>Back to newest reports</button>}
  </div>;
}

function ReportCard({ report, disabled, onResolve }: {
  report: ModerationReport; disabled: boolean; onResolve: (input: ModerationResolutionInput) => Promise<void>;
}) {
  const id = useId();
  const { dateTime } = useTimeFormatters();
  const [action, setAction] = useState<ResolutionAction>();
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const { target, resolution } = report;
  const actions: ResolutionAction[] = ["resolve", "dismiss"];
  if (target.kind === "message" && target.message.canHide) actions.push("hide_message");
  if (report.canRevokeMember) actions.push("revoke_member");
  if (target.kind === "message" && target.message.canHide && report.canRevokeMember) actions.push("hide_message_and_revoke_member");

  useLayoutEffect(() => { if (action) reasonField.current?.focus(); }, [action]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || !reason.trim() || disabled) return;
    setError("");
    try {
      await onResolve({ action, reason: reason.trim() });
    } catch (failure) {
      setError(messageForError(failure, "Could not resolve this report. Refresh and try again."));
    }
  }

  return <article className="moderation-report" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}>{target.kind === "message" ? "Message" : "Profile"} by {target.member.name}</h3>
    <p className="input-hint">Reported by {report.reporter.name} · {dateTime.format(new Date(report.createdAt))}</p>
    <p className="moderation-evidence">{report.reason}</p>
    {target.kind === "message" ? <blockquote className="moderation-evidence">
      {target.message.body && <p>{target.message.body}</p>}
      {target.message.hasAttachments && <p className="input-hint">This message contained attachments.</p>}
    </blockquote> : <div className="moderation-evidence">
      {(target.profile.title || target.profile.team) && <p>{[target.profile.title, target.profile.team].filter(Boolean).join(" · ")}</p>}
      {target.profile.about && <p>{target.profile.about}</p>}
    </div>}
    {resolution ? <div>
      <p><strong>{actionLabels[resolution.action]}</strong> · {resolution.moderator.name} · {dateTime.format(new Date(resolution.resolvedAt))}</p>
      <p className="moderation-evidence">{resolution.reason}</p>
    </div> : action ? <form className="channel-form" onSubmit={(event) => void submit(event)}>
      <h4>{actionLabels[action]}</h4>
      {action === "revoke_member" && <p>Revoking access ends the member's sessions. Existing messages remain visible.</p>}
      {action === "hide_message" && <p>This removes the message and its attachments for everyone. Replies remain visible.</p>}
      {action === "hide_message_and_revoke_member" && <p>This removes the reported message and its attachments and ends the member's sessions. Other messages remain visible.</p>}
      <label htmlFor={`${id}-reason`}>Moderator reason</label>
      <textarea id={`${id}-reason`} ref={reasonField} rows={3} maxLength={moderationReasonLimit} required readOnly={disabled}
        value={reason} onChange={(event) => setReason(event.target.value)} />
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="moderation-toolbar">
        <button className="secondary" type="button" disabled={disabled} onClick={() => { setAction(undefined); setReason(""); setError(""); }}>Cancel</button>
        <button className="primary" type="submit" disabled={disabled || !reason.trim()}>{actionLabels[action]}</button>
      </div>
    </form> : <div className="moderation-toolbar">
      {actions.map((value) => <button key={value} type="button" className="secondary" disabled={disabled}
        onClick={() => setAction(value)}>{actionLabels[value]}</button>)}
    </div>}
  </article>;
}
