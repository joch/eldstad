import { builtInAgentRunDefaults } from "@eldstad/protocol";
import { sql } from "kysely";

export type ChannelAgentRunLimits = { maxTurns: number; timeoutMs: number };

export function channelAgentRunLimits(
  maxTurns: number | null | undefined, timeoutSeconds: number | null | undefined, scheduled: boolean,
): ChannelAgentRunLimits {
  return {
    maxTurns: maxTurns ?? (scheduled ? builtInAgentRunDefaults.scheduledMaxTurns : builtInAgentRunDefaults.maxTurns),
    timeoutMs: (timeoutSeconds ?? builtInAgentRunDefaults.timeoutSeconds) * 1_000,
  };
}

export function channelAgentClaimDeadline(timeoutMs: number) {
  // Keep the claim active while the worker cleans up and records the outcome.
  return sql<Date>`clock_timestamp() + (${timeoutMs + 95_000}::integer * interval '1 millisecond')`;
}
