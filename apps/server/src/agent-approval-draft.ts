import type { AgentApprovalDraftEdits } from "@eldstad/protocol";
import { BuiltInAgentRuntimeError, reviseAgentMessage, type BuiltInAgentProvider } from "./built-in-agent-runtime.js";
import { applyMcpApprovalDraft, type McpApprovalAction } from "./mcp-agent-approval.js";
import { RequestError } from "./store.js";

function draftArguments(action: McpApprovalAction, edits: AgentApprovalDraftEdits, message: string) {
  try {
    return applyMcpApprovalDraft(action, edits);
  } catch {
    throw new RequestError(422, message);
  }
}

export async function reviseMcpApprovalDraft(
  action: McpApprovalAction,
  provider: BuiltInAgentProvider,
  { instructions, edits = {} }: { instructions: string; edits?: AgentApprovalDraftEdits },
  authorize: () => Promise<void>,
) {
  const bodyField = action.draft?.fields.find(({ kind }) => kind === "multiline");
  if (!bodyField) throw new RequestError(409, "This action does not have an editable message draft.");
  const subjectField = action.draft?.fields.find(({ label }) => label === "Subject");
  const current = draftArguments(action, edits, "Check the edited fields before requesting a revision.");
  const body = current[bodyField.key];
  const subject = subjectField && current[subjectField.key];
  if (typeof body !== "string" || (subjectField && typeof subject !== "string")) {
    throw new RequestError(409, "This message draft is no longer available.");
  }
  const result = await reviseAgentMessage({
    provider, instructions, body, subject: typeof subject === "string" ? subject : undefined,
    authorize, signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => {
    if (error instanceof BuiltInAgentRuntimeError) throw new RequestError(502, error.message);
    throw error;
  });
  await authorize();
  const revised = { ...edits, [bodyField.key]: result.body };
  if (subjectField && result.subject !== null) revised[subjectField.key] = result.subject;
  draftArguments(action, revised, "The agent returned a revision that does not fit the message fields. Try a shorter draft.");
  return { edits: revised };
}
