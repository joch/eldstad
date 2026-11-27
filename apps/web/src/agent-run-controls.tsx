import type { BuiltInAgentRun } from "@eldstad/protocol";

export type AgentRunAction = "cancel" | "retry";
type RunStatus = BuiltInAgentRun["status"];

export function isAgentRunActive(status: RunStatus) {
  return status === "queued" || status === "running" || status === "waiting_approval";
}

export function AgentRunControl({ status, canRetry, pending, disabled, onAction }: {
  status: RunStatus;
  canRetry?: boolean;
  pending: boolean;
  disabled?: boolean;
  onAction: (action: AgentRunAction) => void;
}) {
  const active = isAgentRunActive(status);
  if (!active && !(status === "failed" && canRetry)) return null;
  return <button type="button" className="secondary" disabled={disabled || pending}
    onClick={() => onAction(active ? "cancel" : "retry")}>
    {pending ? "Working…" : active ? "Stop" : "Retry"}
  </button>;
}
