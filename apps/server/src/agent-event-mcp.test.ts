import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { checkEventStreamHeaders, createEventStreamFlow } from "./agent-event-mcp.js";

test("MCP event routing checks the event header", async () => {
  const body = { jsonrpc: "2.0", id: "messages", method: "events/stream", params: { name: "message.created" } };
  const headers = new Headers({ "mcp-protocol-version": "2026-07-28", "mcp-method": body.method });
  const missing = checkEventStreamHeaders(body, headers);
  assert.equal(missing?.status, 400);
  assert.equal((await missing?.json()).error.code, -32020);
  headers.set("mcp-name", "agent.mentioned");
  assert.equal(checkEventStreamHeaders(body, headers)?.status, 400);
  headers.set("mcp-name", body.params.name);
  assert.equal(checkEventStreamHeaders(body, headers), undefined);
  headers.set("mcp-name", `=?base64?${Buffer.from(body.params.name).toString("base64")}?=`);
  assert.equal(checkEventStreamHeaders(body, headers), undefined);
});

test("MCP event output waits for the response consumer and wakes on cancellation", async () => {
  const controller = new AbortController();
  const flow = createEventStreamFlow(controller);
  let input: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(value) { input = value; } });
  const response = flow.wrap(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
  const reader = response.body!.getReader();
  const encode = new TextEncoder();
  const decode = new TextDecoder();
  const send = (frame: string) => flow.send(async () => input.enqueue(encode.encode(frame)), controller.signal);
  try {
    input!.enqueue(encode.encode(": keepalive\n\n"));
    await send("data: active\n\n");
    let consumed = false;
    const later = send("data: event\n\n").then(() => { consumed = true; });
    await setImmediate();
    assert.equal(consumed, false);
    assert.equal(decode.decode((await reader.read()).value), "data: active\n\n");
    await later;
    assert.equal(decode.decode((await reader.read()).value), "data: event\n\n");

    await send("data: heartbeat\n\n");
    const pending = assert.rejects(send("data: event\n\n"), { name: "AbortError" });
    await reader.cancel();
    await pending;
  } finally {
    await reader.cancel();
  }
});
