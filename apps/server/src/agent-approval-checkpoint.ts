import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { z } from "zod";

export const approvalDecisionInput = z.strictObject({
  approvalId: z.uuid().transform((value) => value.toLowerCase()),
  decision: z.enum(["approve", "decline"]),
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
