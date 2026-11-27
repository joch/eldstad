import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { z } from "zod";

const approvalId = z.uuid().transform((value) => value.toLowerCase());
const draftEdits = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
  z.union([z.string().max(12_288), z.array(z.string().max(12_288)).max(50)]))
  .refine((edits) => Object.keys(edits).length <= 12 && Buffer.byteLength(JSON.stringify(edits)) <= 12 * 1024);

export const approvalDecisionInput = z.discriminatedUnion("decision", [
  z.strictObject({ approvalId, decision: z.literal("approve"), edits: draftEdits.optional() }),
  z.strictObject({ approvalId, decision: z.literal("decline"), edits: z.never().optional() }),
]);

export const approvalDraftRevisionInput = z.strictObject({
  approvalId,
  instructions: z.string().trim().min(1).max(2_000).refine((value) => !value.includes("\u0000")),
  edits: draftEdits.optional(),
});

function checkpointKey(secret: string, runId: string) {
  return `${secret}:agent-approval:v1:${runId}`;
}

export async function sealAgentCheckpoint<T>(secret: string, runId: string, state: string, context: T) {
  return symmetricEncrypt({ key: checkpointKey(secret, runId), data: JSON.stringify({ state, context }) });
}

export async function readAgentCheckpoint<T>(secret: string, runId: string, checkpoint: string): Promise<{ state: string; context: T }> {
  return JSON.parse(await symmetricDecrypt({ key: checkpointKey(secret, runId), data: checkpoint }));
}
