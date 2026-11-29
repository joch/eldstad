import { RequestError } from "./request-error.js";

export function createChannelBatches<Input, Result>(
  run: (channelId: string, inputs: Input[]) => Promise<Result[]>,
  windowMs: number,
  { maxBatchSize = Infinity, maxPending = Infinity } = {},
) {
  type Entry = { input: Input; resolve: (result: Result) => void; reject: (error: unknown) => void };
  const channels = new Map<string, Entry[]>();
  let queued = 0;

  function schedule(channelId: string, pending: Entry[]) {
    setTimeout(async () => {
      const entries = pending.splice(0, maxBatchSize);
      queued -= entries.length;
      try {
        const results = await run(channelId, entries.map(({ input }) => input));
        entries.forEach(({ resolve }, index) => resolve(results[index]));
      } catch (error) {
        for (const { reject } of entries) reject(error);
      } finally {
        if (pending.length) schedule(channelId, pending);
        else channels.delete(channelId);
      }
    }, windowMs);
  }

  return (channelId: string, input: Input) => new Promise<Result>((resolve, reject) => {
    if (queued >= maxPending) {
      reject(new RequestError(503, "Chat is busy. Try again shortly."));
      return;
    }
    queued++;
    const entry = { input, resolve, reject };
    const pending = channels.get(channelId);
    if (pending) pending.push(entry);
    else {
      const next = [entry];
      channels.set(channelId, next);
      schedule(channelId, next);
    }
  });
}
