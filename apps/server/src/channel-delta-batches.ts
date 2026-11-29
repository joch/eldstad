import type { ChatChannelDelta } from "@eldstad/protocol";
import { createChannelBatches } from "./channel-batches.js";

export type ChannelDeltaReader = { sessionId: string; after: number; scanned: number };
export type ChannelDeltaResult =
  | { kind: "denied" }
  | { kind: "idle"; scanned: number }
  | { kind: "change"; cursor: number }
  | { kind: "delta"; delta: ChatChannelDelta };

export function createChannelDeltaBatches(
  read: (channelId: string, readers: ChannelDeltaReader[]) => Promise<ChannelDeltaResult[]>,
  windowMs = 35,
) {
  return createChannelBatches(read, windowMs);
}
