import type { ChatChannelDelta } from "@eldstad/protocol";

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
  type Entry = { reader: ChannelDeltaReader; resolve: (result: ChannelDeltaResult) => void; reject: (error: unknown) => void };
  type Batch = { pending: Entry[] };
  const channels = new Map<string, Batch>();

  function schedule(channelId: string, batch: Batch) {
    setTimeout(async () => {
      const entries = batch.pending;
      batch.pending = [];
      try {
        const results = await read(channelId, entries.map(({ reader }) => reader));
        entries.forEach(({ resolve }, index) => resolve(results[index]));
      } catch (error) {
        for (const { reject } of entries) reject(error);
      } finally {
        // A subsequent batch may contain commits made during the previous read.
        if (batch.pending.length) schedule(channelId, batch);
        else channels.delete(channelId);
      }
    }, windowMs);
  }

  return (channelId: string, reader: ChannelDeltaReader) => new Promise<ChannelDeltaResult>((resolve, reject) => {
    const batch = channels.get(channelId);
    if (batch) {
      batch.pending.push({ reader, resolve, reject });
    } else {
      const next: Batch = { pending: [{ reader, resolve, reject }] };
      channels.set(channelId, next);
      schedule(channelId, next);
    }
  });
}
