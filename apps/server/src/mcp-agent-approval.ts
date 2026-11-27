import { isDeepStrictEqual, toUSVString } from "node:util";

export type McpApprovalTarget = {
  alias: string;
  toolName: string;
  serverUrl: string;
  binding: string;
};

export type McpApprovalAction = McpApprovalTarget & {
  callId: string;
  arguments: Record<string, unknown>;
};

export type McpApprovalResume = {
  state: string;
  action: McpApprovalAction;
  decision: "approved" | "declined";
};

export type McpApprovalControl = {
  resume?: McpApprovalResume;
  consume(action: McpApprovalAction): Promise<boolean>;
};

export class AgentToolApprovalRequired extends Error {
  constructor(readonly state: string, readonly action: McpApprovalAction) {
    super("This MCP tool call needs approval.");
  }
}

const maxArgumentsBytes = 12 * 1024;
export const maxMcpApprovalStateBytes = 2 * 1024 * 1024;

function canStoreText(text: string) {
  return !text.includes("\0") && toUSVString(text) === text;
}

export function mcpApprovalAction(target: McpApprovalTarget, callId: string, rawArguments: string): McpApprovalAction {
  if (!callId || callId.length > 256 || !canStoreText(callId) || Buffer.byteLength(rawArguments) > maxArgumentsBytes) {
    throw new Error("The tool call is too large to review.");
  }
  const args: unknown = JSON.parse(rawArguments);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("The tool call requires object arguments.");

  // Reject deeply nested input and unsafe property names before comparing or rendering it.
  const queue = [{ value: args, depth: 0 }];
  while (queue.length) {
    const { value, depth } = queue.pop()!;
    if (depth > 20) throw new Error("The tool call is too deeply nested to review.");
    for (const [key, child] of Object.entries(value)) {
      if (!canStoreText(key) || key === "__proto__" || key === "constructor" || key === "prototype" ||
          (typeof child === "string" && !canStoreText(child)) ||
          (typeof child === "number" && !Number.isFinite(child))) throw new Error("The tool call arguments are invalid.");
      if (child && typeof child === "object") queue.push({ value: child, depth: depth + 1 });
    }
  }
  // Compare the JSON that the user will see and the transport will serialize.
  return { ...target, callId, arguments: JSON.parse(JSON.stringify(args)) as Record<string, unknown> };
}

export function sameMcpApprovalAction(left: McpApprovalAction, right: McpApprovalAction) {
  return isDeepStrictEqual(left, right);
}
