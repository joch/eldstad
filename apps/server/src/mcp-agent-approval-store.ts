import type { AgentToolApproval } from "@eldstad/protocol";
import type { McpApprovalAction } from "./mcp-agent-approval.js";

export type ApprovalCheckpoint = { action: McpApprovalAction; checkpoint: string };
export type ApprovalDecision = "approve" | "decline";
export type ApprovalRecord = {
  id: string;
  action: McpApprovalAction | null;
  checkpoint: string | null;
  decision: "pending" | "approved" | "declined" | "started" | "closed";
  expires_at: Date;
  steering_version: number | null;
  connector_revision: string | null;
};

export const expiredApproval = "The MCP action approval expired. Ask the agent again.";
export const changedApproval = "This MCP action is no longer available. Ask the agent again.";
export const uncertainAction = "The MCP action may already have run. Check the result in the connected service before asking again.";

export function approvalSummary(row: Pick<ApprovalRecord, "id" | "action" | "expires_at">): AgentToolApproval | undefined {
  if (!row.action) return;
  const { toolName, serverUrl, arguments: args } = row.action;
  const server = URL.parse(serverUrl);
  if (!server) return;
  return { id: row.id, tool: toolName, server: server.origin, arguments: args, expiresAt: row.expires_at.toISOString() };
}

export function decidedCheckpoint(row: ApprovalRecord) {
  if (row.action && row.checkpoint && (row.decision === "approved" || row.decision === "declined")) {
    return { id: row.id, action: row.action, checkpoint: row.checkpoint, decision: row.decision };
  }
}
