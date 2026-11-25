import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { RunContext } from "@openai/agents";
import { parseBuiltInAgentUrl, publicAgentFetch } from "./built-in-agent-http.js";
import { BuiltInAgentRuntimeError, runBuiltInAgent, testBuiltInAgentProvider, type BuiltInAgentProvider } from "./built-in-agent-runtime.js";
import { opperWebTools } from "./built-in-agent-tools.js";

function streamResponse(...output: object[]): Response {
  const response = {
    id: "resp_fixture",
    object: "response",
    status: "completed",
    output,
    usage: {
      input_tokens: 10,
      output_tokens: 3,
      total_tokens: 13,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  const event = { type: "response.completed", sequence_number: 0, response };
  return new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function modelText(text: string) {
  return { type: "message", id: "msg_fixture", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }] };
}

function modelTool(name: string, args: object) {
  return { type: "function_call", id: "fc_fixture", call_id: "call_fixture", status: "completed",
    name, arguments: JSON.stringify(args) };
}

const profiles: BuiltInAgentProvider[] = [
  { kind: "openai", baseUrl: "https://api.openai.com/v1", model: "fixture-model", apiKey: "fixture-key" },
  { kind: "opper", baseUrl: "https://api.opper.ai/v3/compat", model: "fixture-model", apiKey: "fixture-key" },
];

for (const provider of profiles) {
  test(`connection check uses stateless Responses with streamed tool output through ${provider.kind}`, async () => {
    let requests = 0;
    const transport: typeof fetch = async (input, options) => {
      const request = new Request(input, options);
      assert.equal(request.url, `${provider.baseUrl}/responses`);
      assert.equal(request.headers.get("authorization"), "Bearer fixture-key");
      assert.equal(request.redirect, "error");
      const payload = await request.json();
      assert.equal(payload.store, false);
      assert.equal(payload.stream, true);
      assert.equal(payload.previous_response_id, undefined);
      assert.equal(payload.model, provider.model);
      assert.deepEqual(payload.tools.map(({ name }: { name: string }) => name), ["connection_check"]);
      requests++;
      if (requests === 1) return streamResponse(modelTool("connection_check", { value: "eldstad" }));
      assert.ok(payload.input.some(({ type, call_id, output }: { type: string; call_id: string; output: string }) =>
        type === "function_call_output" && call_id === "call_fixture" && String(output).includes("eldstad-connected")));
      return streamResponse(modelText("eldstad-connected"));
    };
    await testBuiltInAgentProvider(provider, new AbortController().signal, transport);
    assert.equal(requests, 2);
  });
}

test("runtime cannot fetch a permitted page after the requester's access is revoked", async () => {
  const page = "https://example.com/published";
  let revoked = false;
  let requests = 0;
  const transport: typeof fetch = async (input) => {
    requests++;
    assert.equal(String(input), `${profiles[1].baseUrl}/responses`);
    revoked = true;
    return streamResponse(modelTool("read_public_page", { url: page }));
  };
  await assert.rejects(runBuiltInAgent({
    provider: profiles[1],
    name: "Sales",
    instructions: "Answer from the supplied source.",
    input: `Read ${page}.`,
    authorize: async () => { if (revoked) throw new Error("This error is private."); },
    signal: new AbortController().signal,
    web: true,
  }, transport), (error) => error instanceof BuiltInAgentRuntimeError && !error.retryable && /no longer has access/.test(error.message));
  assert.equal(requests, 1);
});

test("Opper page reading accepts a named domain and keeps unrelated addresses outside its allowlist", async () => {
  const provider = profiles[1];
  const input = JSON.stringify({ request: "Can you check what the opper.ai website says? Email hello@unrelated.example." });
  const requests: string[] = [];
  const tools = opperWebTools(input, provider, {
    signal: new AbortController().signal,
    authorize: async () => {},
    transport: async (target, options) => {
      const request = new Request(target, options);
      assert.equal(request.url, "https://api.opper.ai/v3/tools/web/fetch");
      const { url } = await request.json();
      requests.push(url);
      return Response.json({ url, content: "Public website content." });
    },
  });
  const read = tools.find((tool) => tool.type === "function" && tool.name === "read_public_page");
  assert.ok(read?.type === "function");
  const context = new RunContext();
  for (const url of ["https://unrelated.example/", "https://opper.ai/private-path", "http://opper.ai/"]) {
    await read.invoke(context, JSON.stringify({ url }));
  }
  assert.deepEqual(requests, []);
  const result = await read.invoke(context, JSON.stringify({ url: "https://opper.ai/" }));
  assert.deepEqual(result, { url: "https://opper.ai/", text: "Public website content." });
  assert.deepEqual(await read.invoke(context, JSON.stringify({ url: "opper.ai" })), result);
  assert.deepEqual(requests, ["https://opper.ai/", "https://opper.ai/"]);
});

test("OpenAI uses hosted web search and includes clickable links from provider citations", async () => {
  const provider = profiles[0];
  const page = "https://example.com/public-report";
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, `${provider.baseUrl}/responses`);
    const body = await request.json();
    assert.equal(body.store, false);
    assert.equal(body.max_tool_calls, 3);
    assert.deepEqual(body.tools.map(({ type }: { type: string }) => type), ["web_search"]);
    const message = modelText("The report is public.");
    return streamResponse(
      { id: "ws_fixture", type: "web_search_call", status: "completed", action: { type: "search", query: "public report" } },
      { ...message, content: [{ ...message.content[0], annotations: [
        { type: "url_citation", url: page, title: "Public report", start_index: 0, end_index: 20 },
        { type: "url_citation", url: page, title: "Duplicate", start_index: 0, end_index: 20 },
        { type: "url_citation", url: "javascript:alert(1)", title: "Invalid URL", start_index: 0, end_index: 20 },
      ] }] },
    );
  };
  const answer = await runBuiltInAgent({
    provider, name: "Sales", instructions: "Find the public report.", input: "Find the public report.",
    authorize: async () => {}, signal: new AbortController().signal, web: true,
  }, transport);
  assert.equal(answer, `The report is public.\n\nSources\n${page}`);
});

test("agent endpoint validation rejects known local addresses and response size is enforced while streaming", async () => {
  for (const input of [
    "https://127.0.0.1/", "https://[::ffff:169.254.169.254]/", "https://[::1]/", "https://test.localhost/",
    "https://intranet/", "https://login:password@example.com/", "http://example.com/", "https://example.com/#fragment",
  ]) {
    assert.throws(() => parseBuiltInAgentUrl(input));
  }
  const boundedFetch = publicAgentFetch({
    signal: new AbortController().signal,
    authorize: async () => {},
    maxBytes: 12,
    timeout: 1_000,
    transport: async () => new Response("A response beyond its allotted size."),
  });
  const response = await boundedFetch("https://example.com/");
  await assert.rejects(response.text(), /too large/);
});

test("the agent dispatcher works with Node's native fetch", async (t) => {
  const server = createServer((_request, response) => response.end("ok"));
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const request = publicAgentFetch({
    signal: new AbortController().signal,
    authorize: async () => {},
    maxBytes: 100,
    timeout: 2_000,
    // Redirect only this test transport to a local server to exercise the real dispatcher.
    transport: (_input, options) => fetch(`http://127.0.0.1:${address.port}/`, options),
  });
  assert.equal(await (await request("https://example.com/")).text(), "ok");
});

test("provider messages and credentials are omitted from failure details", async () => {
  await assert.rejects(testBuiltInAgentProvider(profiles[0], new AbortController().signal, async () =>
    Response.json({ error: { message: "private credential fixture-key" } }, { status: 401 })),
  (error) => error instanceof BuiltInAgentRuntimeError && !error.retryable &&
    /Initial streamed response failed/.test(error.message) && !error.message.includes("fixture-key"));
});
