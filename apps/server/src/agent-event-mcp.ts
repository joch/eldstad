import { setTimeout as wait } from "node:timers/promises";
import {
  ProtocolError, ProtocolErrorCode, SUBSCRIPTION_ID_META_KEY,
  type McpServer, type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AgentEvents } from "./agent-events.js";
import { RequestError } from "./request-error.js";
import type { AgentPrincipal } from "./store.js";

export const eventsExtension = "io.modelcontextprotocol/events";
const streamMethod = "events/stream";
const forbidden = -32024;
const maxIdleReadMs = 15_000;
const streamParams = z.object({
  name: z.string(), arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullable().optional(), maxAgeMs: z.number().int().nonnegative().optional(),
  heartbeatMs: z.number().int().positive().optional(),
});
const listParams = z.object({ cursor: z.string().optional() });
const resultSchema = z.looseObject({});
const streamEnvelope = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number().int()]), method: z.literal(streamMethod),
  params: z.object({ name: z.string() }),
});

function protocolError(error: RequestError) {
  if ([401, 403, 404].includes(error.statusCode)) return new ProtocolError(forbidden, "This event subscription is unavailable.");
  if (error.statusCode === 400) return new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
  if (error.statusCode === 429 || error.statusCode === 503) return new ProtocolError(-32025, error.message, { limit: "streams" });
  return new ProtocolError(ProtocolErrorCode.InternalError, "Eldstad could not deliver events.");
}

export function checkEventStreamHeaders(body: unknown, headers: Headers): Response | undefined {
  const parsed = streamEnvelope.safeParse(body);
  if (!parsed.success || headers.get("mcp-protocol-version") !== "2026-07-28" || headers.get("mcp-method") !== streamMethod) return;
  const name = headers.get("mcp-name");
  let decoded = name;
  if (name?.startsWith("=?base64?")) {
    const base64 = /^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(name)?.[1];
    decoded = base64 ? Buffer.from(base64, "base64").toString("utf8") : null;
  }
  if (decoded === parsed.data.params.name) return;
  const error = { code: -32020, message: "The Mcp-Name header must match the event name." };
  return Response.json({ jsonrpc: "2.0", id: parsed.data.id, error }, { status: 400 });
}

type StreamFlow = ReturnType<typeof createEventStreamFlow>;

// The SDK fulfills notify() as soon as it enqueues a frame. Wait for the HTTP
// consumer to pull it before requesting another, so slow clients bound memory.
export function createEventStreamFlow(controller: AbortController) {
  let consume: (() => void) | undefined;
  return {
    async send(notify: () => Promise<void>, requestSignal: AbortSignal) {
      const signal = AbortSignal.any([controller.signal, requestSignal]);
      signal.throwIfAborted();
      const pulled = new Promise<void>((resolve) => { consume = resolve; });
      const cancel = () => consume?.();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await notify();
        await pulled;
        signal.throwIfAborted();
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        consume = undefined;
      }
    },
    wrap(response: Response): Response {
      if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return response;
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(output) {
          // The event extension emits JSON heartbeat notifications with the cursor.
          // Skip the SDK's independent SSE comment keepalives on this response.
          for (;;) {
            const { done, value } = await reader.read();
            if (done) { output.close(); return; }
            if (value[0] === 58) continue;
            output.enqueue(value);
            consume?.();
            return;
          }
        },
        cancel(reason) {
          controller.abort();
          return reader.cancel(reason);
        },
      });
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store, no-transform");
      headers.set("X-Accel-Buffering", "no");
      return new Response(body, { status: response.status, headers });
    },
  };
}

type EventSource = Pick<AgentEvents, "definitions" | "read" | "watch">;

export function registerAgentEventMcp(server: McpServer, events: EventSource, agent: AgentPrincipal,
  flow: StreamFlow | undefined, warn: (error: unknown) => void) {
  server.server.registerCapabilities({ extensions: { [eventsExtension]: {} } });
  server.server.setRequestHandler("events/list", { params: listParams, result: resultSchema }, async ({ cursor }) => {
    if (cursor !== undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "This event catalog has one page.");
    return { events: events.definitions(agent) };
  });
  server.server.setRequestHandler(streamMethod, { params: streamParams, result: resultSchema }, async (params, { mcpReq }) => {
    if (!flow) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Open the subscription as a Streamable HTTP request.");
    if (params.name !== "agent.mentioned" && params.name !== "message.created") {
      throw new ProtocolError(-32023, "Unknown event type.", { kind: "event" });
    }
    const name = params.name;
    let watch: ReturnType<AgentEvents["watch"]>;
    try { watch = events.watch(agent, name, params.arguments); }
    catch (error) { throw error instanceof RequestError ? protocolError(error) : error; }
    try {
      return await streamAgentEvents(events, agent, name, params, mcpReq, flow, watch, warn);
    } finally {
      watch.release();
    }
  });
}

async function streamAgentEvents(events: EventSource, agent: AgentPrincipal, name: "agent.mentioned" | "message.created",
  params: z.infer<typeof streamParams>, request: ServerContext["mcpReq"], flow: StreamFlow,
  watch: ReturnType<AgentEvents["watch"]>, warn: (error: unknown) => void) {
  const expiration = agent.oauth && AbortSignal.timeout(Math.max(0, agent.oauth.expiresAt.getTime() - Date.now()));
  const signal = AbortSignal.any([request.signal, watch.signal, ...(expiration ? [expiration] : [])]);
  const meta = { [SUBSCRIPTION_ID_META_KEY]: request.id };
  const heartbeatMs = Math.min(60_000, Math.max(1_000, params.heartbeatMs ?? 30_000));
  let cursor = params.cursor ?? null;
  let replayCutoff = cursor !== null && params.maxAgeMs !== undefined
    ? new Date(Math.max(0, Date.now() - params.maxAgeMs)) : undefined;
  let heartbeatAt = Date.now() + heartbeatMs;
  let active = false;

  async function send(kind: string, data: Record<string, unknown>) {
    signal.throwIfAborted();
    await flow.send(() => request.notify({ method: `notifications/events/${kind}`, params: { ...data, _meta: meta } }), signal);
    heartbeatAt = Date.now() + heartbeatMs;
  }

  while (!signal.aborted) {
    const revision = watch.accessRevision;
    let page: Awaited<ReturnType<AgentEvents["read"]>>;
    try {
      page = await events.read(agent, name, params.arguments, cursor, replayCutoff);
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof RequestError) {
        const failure = protocolError(error);
        if (!active) throw failure;
        await send("terminated", { error: { code: failure.code, message: failure.message } });
        break;
      }
      warn(error);
      if (!active) throw new ProtocolError(ProtocolErrorCode.InternalError, "Eldstad could not open the event subscription.");
      await send("error", { error: { code: ProtocolErrorCode.InternalError, message: "Eldstad could not check for new events." } });
      await wait(1_000, undefined, { signal }).catch(() => undefined);
      continue;
    }
    if (signal.aborted) break;
    if (revision !== watch.accessRevision) continue;
    if (!active || page.truncated) {
      await send("active", { cursor: page.startCursor, truncated: page.truncated, heartbeatMs });
      cursor = page.startCursor;
      active = true;
    }
    for (const event of page.events) {
      if (signal.aborted || revision !== watch.accessRevision) break;
      await send("event", event);
      cursor = event.cursor;
    }
    if (signal.aborted) break;
    if (revision !== watch.accessRevision) continue;
    cursor = page.cursor;
    if (Date.now() >= heartbeatAt) await send("heartbeat", { cursor });
    if (!page.hasMore) {
      replayCutoff = undefined;
      await watch.waitForChange(Math.min(maxIdleReadMs, Math.max(0, heartbeatAt - Date.now())), signal);
    }
  }
  return { _meta: meta };
}
