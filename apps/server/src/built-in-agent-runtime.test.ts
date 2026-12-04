import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import type { PersonalAgentWritingDraftContent, ScheduledChannelAgentRunEvent } from "@eldstad/protocol";
import { RunContext } from "@openai/agents";
import { parseBuiltInAgentUrl, publicAgentFetch } from "./built-in-agent-http.js";
import { AgentRunTrace } from "./built-in-agent-run-trace.js";
import {
  BuiltInAgentRuntimeError, runBuiltInAgent, runPersonalAgentModel, testBuiltInAgentProvider,
  type BuiltInAgentConnector, type BuiltInAgentProvider,
} from "./built-in-agent-runtime.js";
import { opperWebTools } from "./built-in-agent-tools.js";
import { AgentToolApprovalRequired, applyMcpApprovalDraft, discoverMcpApprovalDraft, mcpApprovalAction, sameMcpApprovalAction,
  type McpApprovalAction, type McpApprovalControl } from "./mcp-agent-approval.js";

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

function modelTool(name: string, args: object, id = "fixture") {
  return { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, status: "completed",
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

test("the personal agent stages editable text and still replies in chat", async () => {
  const thread = { channelId: "d3b1e43d-6bb0-40d4-94f0-98c40a8488ac", threadId: "16428ada-9e9f-4fdc-94b7-a0adce3be0b9" };
  const candidate = { title: "Pilot reply", text: "Quick update.\n\nMy manual edit stays here.", thread };
  const input = { question: "Shorten the opening", writingDraft: { ...candidate, text: "Long opening.\n\nMy manual edit stays here." } };
  const captured: PersonalAgentWritingDraftContent[] = [];
  let requests = 0;
  const transport: typeof fetch = async (input, options) => {
    const payload = await new Request(input, options).json();
    assert.deepEqual(payload.tools.map(({ name }: { name: string }) => name), ["write_draft"]);
    requests++;
    if (requests === 1) {
      assert.match(JSON.stringify(payload.input), /My manual edit stays here/);
      return streamResponse(modelTool("write_draft", { ...candidate, newDraft: false }));
    }
    assert.deepEqual(captured, [candidate]);
    assert.ok(payload.input.some(({ type, output }: { type: string; output: string }) =>
      type === "function_call_output" && /accepted for the private editor/.test(output)));
    return streamResponse(modelText("I shortened the opening."));
  };
  const answer = await runPersonalAgentModel({
    provider: profiles[0]!, input: JSON.stringify(input), authorize: async () => {},
    signal: new AbortController().signal, writeDraft: async (draft, startsNew) => {
      assert.equal(startsNew, false);
      captured.push(draft);
    },
  }, transport);
  assert.equal(answer, "I shortened the opening.");
  assert.equal(requests, 2);
});

function mcpFixture(
  label: string,
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } = { readOnlyHint: true },
  tool = { name: "lookup", inputSchema: { type: "object" } as Record<string, unknown> },
) {
  const config = { url: `https://mcp.example.com/${label}`, token: `token-${label}`, tools: [tool.name] };
  const calls: unknown[] = [];
  let closed = false;
  return {
    config,
    calls,
    get closed() { return closed; },
    async respond(request: Request) {
      assert.equal(request.headers.get("authorization"), `Bearer ${config.token}`);
      assert.equal(request.redirect, "error");
      if (request.method === "GET") return new Response(null, { status: 405 });
      if (request.method === "DELETE") {
        assert.equal(request.headers.get("mcp-session-id"), label);
        closed = true;
        return new Response(null, { status: 204 });
      }
      assert.equal(request.method, "POST");
      const message = await request.json();
      const reply = (result: unknown, headers?: HeadersInit) => Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers });
      switch (message.method) {
        case "initialize":
          return reply({
            protocolVersion: message.params.protocolVersion,
            serverInfo: { name: label, version: "1.0.0" },
            capabilities: { tools: {} },
          }, { "mcp-session-id": label });
        case "notifications/initialized":
          return new Response(null, { status: 202 });
        case "tools/list":
          return reply({ tools: [{ ...tool, annotations }] });
        case "tools/call":
          calls.push(message.params);
          return reply({ content: [{ type: "text", text: `${label} result` }] });
        default:
          throw new Error(`Unexpected MCP method ${message.method}`);
      }
    },
  };
}

function connectorRun(...connectors: BuiltInAgentConnector[]) {
  return {
    provider: profiles[0], name: "Sales", instructions: "Compare the two sources.", input: "Which record matches?", webContext: { requestText: [] },
    authorize: async () => {}, signal: new AbortController().signal, web: false, connectors,
  };
}

test("runtime routes same-named tools to their selected MCP servers and closes both sessions", async () => {
  const crm = mcpFixture("crm");
  const catalog = mcpFixture("catalog");
  let modelRequests = 0;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === crm.config.url) return crm.respond(request);
    if (request.url === catalog.config.url) return catalog.respond(request);
    assert.equal(request.url, `${profiles[0].baseUrl}/responses`);
    assert.equal(request.headers.get("authorization"), "Bearer fixture-key");
    const payload = await request.json();
    assert.deepEqual(payload.tools.map(({ name }: { name: string }) => name), ["connector_1", "connector_2_1"]);
    modelRequests++;
    if (modelRequests === 1) return streamResponse(modelTool("connector_1", {}, "crm"));
    if (modelRequests === 2) return streamResponse(modelTool("connector_2_1", {}, "catalog"));
    const outputs = payload.input.filter(({ type }: { type: string }) => type === "function_call_output");
    assert.deepEqual(outputs.map(({ call_id, output }: { call_id: string; output: string }) => [call_id, JSON.parse(output)]), [
      ["call_crm", ["crm result"]],
      ["call_catalog", ["catalog result"]],
    ]);
    return streamResponse(modelText("Both records match."));
  };

  assert.equal(await runBuiltInAgent(connectorRun(crm.config, catalog.config), transport), "Both records match.");
  assert.equal(modelRequests, 3);
  for (const connector of [crm, catalog]) {
    assert.deepEqual(connector.calls, [{ name: "lookup", arguments: {} }]);
    assert.ok(connector.closed);
  }
});

for (const { scheduled, limit, answerAt, override } of [
  { scheduled: true, limit: 50, answerAt: 50 },
  { scheduled: true, limit: 50, answerAt: 51 },
  { scheduled: false, limit: 5, answerAt: 6 },
  { scheduled: false, limit: 8, answerAt: 8, override: true },
]) {
  const trigger = scheduled ? "scheduled" : "interactive";
  test(`the ${trigger} channel agent allows ${limit} model turns when an answer needs ${answerAt}`, async () => {
    const repository = mcpFixture("repository");
    let turns = 0;
    const transport: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url === repository.config.url) return repository.respond(request);
      assert.equal(request.url, `${profiles[0].baseUrl}/responses`);
      turns++;
      if (turns === answerAt) return streamResponse(modelText("The repository summary is ready."));
      return streamResponse(modelTool("connector_1", {}, `lookup_${turns}`));
    };
    const result = runBuiltInAgent({
      ...connectorRun(repository.config), scheduled,
      ...(override && { limits: { maxTurns: limit, timeoutMs: 55_000 } }),
    }, transport);
    if (answerAt <= limit) {
      assert.equal(await result, "The repository summary is ready.");
    } else {
      await assert.rejects(result, /reached its model-turn limit/);
    }
    assert.equal(turns, limit);
    assert.equal(repository.calls.length, Math.min(answerAt - 1, limit));
    assert.ok(repository.closed);
  });
}

test("the configured channel timeout replaces both run and model deadlines", async ({ mock }) => {
  const timeoutMs = 240_000;
  const nativeTimeout = AbortSignal.timeout;
  const deadlines = mock.method(AbortSignal, "timeout", (milliseconds: number) => nativeTimeout(milliseconds));
  const result = await runBuiltInAgent({
    ...connectorRun(), limits: { maxTurns: 8, timeoutMs },
  }, async () => streamResponse(modelText("The repository summary is ready.")));

  assert.equal(result, "The repository summary is ready.");
  assert.deepEqual(deadlines.mock.calls.map(({ arguments: args }) => args[0]), [timeoutMs, timeoutMs]);
});

test("runtime closes open MCP sessions and skips the model when a selected tool is unsafe", async () => {
  const crm = mcpFixture("crm");
  const catalog = mcpFixture("catalog", { readOnlyHint: true, destructiveHint: true });
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === crm.config.url) return crm.respond(request);
    if (request.url === catalog.config.url) return catalog.respond(request);
    assert.fail("A failed MCP tool check must stop the run before the model is called.");
  };

  await assert.rejects(runBuiltInAgent(connectorRun(crm.config, catalog.config), transport),
    (error) => error instanceof BuiltInAgentRuntimeError && error.retryable && /selected read-only tool/.test(error.message));
  for (const connector of [crm, catalog]) {
    assert.deepEqual(connector.calls, []);
    assert.ok(connector.closed);
  }
});

for (const kind of ["channel", "personal"] as const) {
  test(`the ${kind} runtime pauses autodiscovered writes and resumes exactly the approved arguments`, async () => {
    const crm = mcpFixture("crm", { readOnlyHint: true, destructiveHint: true });
    const connector = { ...crm.config, tools: [], approvalBinding: "v1" };
    const args = { customer: "Cedar", change: { name: "Cedar Studio" } };
    const consumed: McpApprovalAction[] = [];
    let result: string | undefined;
    const transport: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url === crm.config.url) return crm.respond(request);
      const payload = await request.json();
      assert.deepEqual(payload.tools.map(({ name }: { name: string }) => name), ["connector_1"]);
      const output = payload.input.find(({ type }: { type: string }) => type === "function_call_output");
      if (!output) return streamResponse(modelTool("connector_1", args));
      result = output.output;
      return streamResponse(modelText("Finished the request."));
    };
    const consume: McpApprovalControl["consume"] = async (action) => {
      if (consumed.length) return null;
      consumed.push(action);
      return {};
    };
    const invoke = (approval: McpApprovalControl, config = connector) => {
      const request = { ...connectorRun(config), approval };
      return kind === "personal" ? runPersonalAgentModel(request, transport) : runBuiltInAgent(request, transport);
    };
    let pending: AgentToolApprovalRequired | undefined;
    await assert.rejects(invoke({ consume }), (error) => {
      if (!(error instanceof AgentToolApprovalRequired)) return false;
      pending = error;
      return true;
    });
    assert.ok(pending);
    assert.deepEqual(crm.calls, []);
    assert.equal(consumed.length, 0);
    assert.equal(pending.action.toolName, "lookup");
    assert.equal(pending.action.serverUrl, crm.config.url);
    assert.equal(pending.action.callId, "call_fixture");
    assert.deepEqual(pending.action.arguments, args);
    assert.equal(pending.action.draft, undefined);
    assert.ok(!pending.state.includes(crm.config.token));

    const allowed = { state: pending.state, action: pending.action, decision: "approved" } as const;
    assert.throws(() => applyMcpApprovalDraft(allowed.action, { customer: "Pine" }), /displayed draft fields/);
    await assert.rejects(invoke({ consume, resume: { ...allowed, action: {
      ...allowed.action, arguments: { ...args, customer: "Pine" },
    } } }), /changed before the agent could resume/);
    await assert.rejects(invoke({ consume, resume: allowed }, { ...connector, approvalBinding: "v2" }),
      /changed before the agent could resume/);
    assert.deepEqual(crm.calls, []);

    assert.equal(await invoke({ consume, resume: { ...allowed, decision: "declined" } }), "Finished the request.");
    assert.deepEqual(crm.calls, []);
    assert.equal(consumed.length, 0);
    assert.match(result ?? "", /requester declined/i);

    assert.equal(await invoke({ consume, resume: allowed }), "Finished the request.");
    assert.deepEqual(consumed, [pending.action]);
    assert.deepEqual(crm.calls, [{ name: "lookup", arguments: args }]);
    assert.match(result ?? "", /crm result/);
    assert.equal(await invoke({ consume, resume: allowed }), "Finished the request.");
    assert.deepEqual(crm.calls, [{ name: "lookup", arguments: args }], "replaying an approved snapshot sends no second write");
  });
}

test("an edited draft sends revised fields once and keeps the original tool call and locked arguments", async () => {
  const mail = mcpFixture("mail", {}, {
    name: "gmail_send_email",
    inputSchema: {
      type: "object",
      properties: {
        recipients: { type: "array", items: { type: "string", format: "email" }, minItems: 1, maxItems: 2 },
        subject: { type: "string", maxLength: 40 },
        body: { type: "string", minLength: 1, maxLength: 120 },
        threadId: { type: "string" },
      },
    },
  });
  const connector = { ...mail.config, tools: [], approvalBinding: "v1" };
  const original = { recipients: ["proposed@example.com"], subject: "Status", body: "Old wording.", threadId: "mail-123" };
  const edits = { recipients: ["reviewed@example.com"], body: "New wording.\nThank you." };
  const request = connectorRun(connector);
  const consumed: McpApprovalAction[] = [];
  let toolResult: string | undefined;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === mail.config.url) return mail.respond(request);
    const payload = await request.json();
    const output = payload.input.find(({ type }: { type: string }) => type === "function_call_output");
    if (!output) return streamResponse(modelTool("connector_1", original));
    const call = payload.input.find(({ type }: { type: string }) => type === "function_call");
    assert.deepEqual(JSON.parse(call.arguments), original);
    toolResult = output.output;
    return streamResponse(modelText("Finished the request."));
  };
  const consume: McpApprovalControl["consume"] = async (action) => {
    if (consumed.length) return null;
    consumed.push(action);
    return edits;
  };
  let pending: AgentToolApprovalRequired | undefined;
  await assert.rejects(runBuiltInAgent({ ...request, approval: { consume } }, transport), (error) => {
    if (!(error instanceof AgentToolApprovalRequired)) return false;
    pending = error;
    return true;
  });
  assert.ok(pending);
  const { state, action } = pending;
  assert.deepEqual(action.draft?.fields.map(({ key, kind }) => [key, kind]), [
    ["recipients", "recipients"], ["subject", "text"], ["body", "multiline"],
  ]);
  assert.throws(() => applyMcpApprovalDraft(action, { threadId: "other" }), /displayed draft fields/);
  assert.throws(() => applyMcpApprovalDraft(action, { subject: "Status\nBcc: someone@example.com" }), /subject field/);
  assert.throws(() => applyMcpApprovalDraft(action, { body: "😀".repeat(121) }), /message field/);
  assert.throws(() => applyMcpApprovalDraft(action, { recipients: "reviewed@example.com" }), /to field/);
  assert.throws(() => applyMcpApprovalDraft(action, { recipients: ["invalid"] }), /to field/);
  assert.throws(() => applyMcpApprovalDraft(action, { recipients: [] }), /to field/);
  assert.deepEqual(mail.calls, []);

  const approval = { consume, resume: { state, action, decision: "approved" } as const };
  assert.equal(await runBuiltInAgent({ ...request, approval }, transport), "Finished the request.");
  assert.deepEqual(consumed, [action]);
  assert.deepEqual(action.arguments, original);
  const expected = [{ name: "gmail_send_email", arguments: { ...original, ...edits } }];
  assert.deepEqual(mail.calls, expected);
  assert.match(toolResult ?? "", /edited these arguments before approval: recipients, body/);
  assert.match(toolResult ?? "", /mail result/);
  assert.doesNotMatch(toolResult ?? "", /reviewed@example\.com|New wording/);
  assert.equal(await runBuiltInAgent({ ...request, approval }, transport), "Finished the request.");
  assert.deepEqual(mail.calls, expected);
});

test("a rich or ambiguous message retains argument-only approval", () => {
  const target = {
    alias: "connector_1", toolName: "send_email", serverUrl: "https://mcp.example.com", binding: "v1",
    draft: discoverMcpApprovalDraft("send_email", {
      type: "object", properties: {
        to: { type: "string" }, recipient: { type: "string" }, body: { type: "string" }, html: { type: "string" },
      },
    }),
  };
  const review = (args: Record<string, unknown>) => mcpApprovalAction(target, "call_fixture", JSON.stringify(args));
  const current = review({ to: "one@example.com", body: "Plain." });
  assert.ok(current.draft);
  const { draft, ...legacy } = current;
  assert.ok(sameMcpApprovalAction(current, legacy));
  assert.equal(sameMcpApprovalAction(legacy, current), false);
  assert.throws(() => applyMcpApprovalDraft(legacy, { body: "Edited." }), /displayed draft fields/);
  assert.equal(review({ body: "Fallback.", html: "<b>Rich.</b>" }).draft, undefined);
  assert.equal(review({ body: "First draft.", text: "Other draft." }).draft, undefined);
  assert.equal(review({ body: "Plain.", to: "one@example.com", recipient: "two@example.com" }).draft, undefined);
});

test("an OAuth 401 response does not replay an approved write", async () => {
  const crm = mcpFixture("crm", {});
  let rereads = 0;
  let writeAttempts = 0;
  const oauth = {
    async token(rejected?: string) {
      if (rejected) rereads++;
      return crm.config.token;
    },
    async reject() {},
  };
  const req = connectorRun({ ...crm.config, tools: [], approvalBinding: "v1", oauth });
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === crm.config.url) {
      if (request.method === "POST" && (await request.clone().json()).method === "tools/call") {
        writeAttempts++;
        return new Response(null, { status: 401 });
      }
      return crm.respond(request);
    }
    const payload = await request.json();
    return payload.input.some(({ type }: { type: string }) => type === "function_call_output")
      ? streamResponse(modelText("The action could not be confirmed.")) : streamResponse(modelTool("connector_1", {}));
  };
  const consume = async () => ({});
  let interrupted: AgentToolApprovalRequired | undefined;
  await assert.rejects(runBuiltInAgent({ ...req, approval: { consume } }, transport), (error) => {
    if (!(error instanceof AgentToolApprovalRequired)) return false;
    interrupted = error;
    return true;
  });
  assert.ok(interrupted);
  const resume = { state: interrupted.state, action: interrupted.action, decision: "approved" } as const;
  assert.equal(await runBuiltInAgent({ ...req, approval: { consume, resume } }, transport), "The action could not be confirmed.");
  assert.equal(writeAttempts, 1);
  assert.equal(rereads, 0);
});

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
    webContext: { requestText: [`Read ${page}.`] },
    authorize: async () => { if (revoked) throw new Error("This error is private."); },
    signal: new AbortController().signal,
    web: true,
  }, transport), (error) => error instanceof BuiltInAgentRuntimeError && !error.retryable && /no longer has access/.test(error.message));
  assert.equal(requests, 1);
});

test("Opper page reading keeps the generated Eldstad thread link out of the public allowlist", async () => {
  const threadUrl = "https://chat.example.com/threads/example-thread";
  const publicUrl = "https://public.example.com/report";
  const provider = profiles[1];
  const fetched: string[] = [];
  let modelRequests = 0;
  const transport: typeof fetch = async (input, options) => {
    const request = new Request(input, options);
    const body = await request.json();
    if (request.url === "https://api.opper.ai/v3/tools/web/fetch") {
      fetched.push(body.url);
      return Response.json({ url: body.url, content: "A public report." });
    }
    assert.equal(request.url, `${provider.baseUrl}/responses`);
    modelRequests++;
    if (modelRequests === 1) return streamResponse(modelTool("read_public_page", { url: threadUrl }, "private"));
    if (modelRequests === 2) return streamResponse(modelTool("read_public_page", { url: publicUrl }, "public"));
    return streamResponse(modelText("The public report is available."));
  };
  const input = `Read ${publicUrl}.`;
  assert.equal(await runBuiltInAgent({ ...connectorRun(), provider, web: true, webContext: { requestText: [input] },
    input: JSON.stringify({ threadUrl, request: { body: input } }),
  }, transport), "The public report is available.");
  assert.deepEqual(fetched, [publicUrl]);
});

test("Opper page reading accepts a bare domain, keeps context links exact, and updates access with requester follow-ups", async () => {
  const provider = profiles[1];
  const request = "Can you check what the opper.ai website says? Email hello@unrelated.example.";
  const related = "The earlier reply included https://public.example.com/reference.";
  const requests: string[] = [];
  let steering: string[] = [];
  const tools = opperWebTools({ requestText: [request], relatedText: [related] }, provider, {
    signal: new AbortController().signal,
    authorize: async () => {},
    transport: async (target, options) => {
      const request = new Request(target, options);
      assert.equal(request.url, "https://api.opper.ai/v3/tools/web/fetch");
      const { url } = await request.json();
      requests.push(url);
      return Response.json({ url, content: "Public website content." });
    },
  }, () => steering);
  const read = tools.find((tool) => tool.type === "function" && tool.name === "read_public_page");
  assert.ok(read?.type === "function");
  const context = new RunContext();
  for (const url of ["https://unrelated.example/", "https://public.example.com/other", "http://opper.ai/"]) {
    await read.invoke(context, JSON.stringify({ url }));
  }
  assert.deepEqual(requests, []);
  const result = await read.invoke(context, JSON.stringify({ url: "https://opper.ai/" }));
  assert.deepEqual(result, { url: "https://opper.ai/", text: "Public website content." });
  assert.deepEqual(await read.invoke(context, JSON.stringify({ url: "opper.ai" })), result);
  await read.invoke(context, JSON.stringify({ url: "https://opper.ai/help" }));
  await read.invoke(context, JSON.stringify({ url: "https://public.example.com/reference" }));
  assert.deepEqual(requests, ["https://opper.ai/", "https://opper.ai/", "https://opper.ai/help", "https://public.example.com/reference"]);

  steering = ["Also read example.org/about, please."];
  const steeredUrl = JSON.stringify({ url: "example.org/team" });
  await read.invoke(context, steeredUrl);
  steering = [];
  await read.invoke(context, steeredUrl);
  assert.deepEqual(requests, ["https://opper.ai/", "https://opper.ai/", "https://opper.ai/help", "https://public.example.com/reference",
    "https://example.org/team"]);
});

test("Opper page reading can open a different path on an origin named in the current request", async () => {
  const listing = "https://github.com/joch/eldstad/commits/main/";
  const pull = "https://github.com/joch/eldstad/pull/66";
  const fetched: string[] = [];
  const read = opperWebTools({ requestText: [`Read ${listing}#latest for more information.`,
    "The log contains prefixhttps://embedded.example/page and http://ignored.example/path/https://nested.example/page."] }, profiles[1], {
    signal: new AbortController().signal,
    authorize: async () => {},
    transport: async (target, options) => {
      const request = new Request(target, options);
      assert.equal(request.url, "https://api.opper.ai/v3/tools/web/fetch");
      const { url } = await request.json();
      fetched.push(url);
      return Response.json({ url, content: "Public pull request details." });
    },
  }).find((tool) => tool.type === "function" && tool.name === "read_public_page");
  assert.ok(read?.type === "function");
  const context = new RunContext();
  for (const url of ["https://api.github.com/repos/joch/eldstad/pulls/66", "https://github.com.example.com/pull/66",
    "https://github.com:8443/joch/eldstad/pull/66", "http://github.com/joch/eldstad/pull/66",
    "https://embedded.example/other", "https://nested.example/other", pull]) {
    await read.invoke(context, JSON.stringify({ url }));
  }
  assert.deepEqual(fetched, [pull]);
});

test("Opper page reading follows exact same-origin Markdown links and records safe fetch details", async () => {
  const listing = "https://github.com/joch/eldstad/commits/main";
  const pull = "https://github.com/joch/eldstad/pull/63?token=fixture-only";
  const missingPull = "https://github.com/joch/eldstad/pull/65";
  const redirected = "https://github.com/redirected";
  const requests: string[] = [];
  const events: Omit<ScheduledChannelAgentRunEvent, "id" | "at">[] = [];
  const read = opperWebTools({ requestText: [], relatedText: [`Read ${listing} and ${redirected}.`] }, profiles[1], {
    signal: new AbortController().signal,
    authorize: async () => {},
    trace: new AgentRunTrace(async (event) => { events.push(event); }),
    transport: async (target, options) => {
      const request = new Request(target, options);
      assert.equal(request.url, "https://api.opper.ai/v3/tools/web/fetch");
      const { url } = await request.json();
      requests.push(url);
      if (url === listing) return Response.json({ url, content: [
        "[PR 63](../pull/63?token=fixture-only)",
        "[PR 65][missing]",
        "[missing]: /joch/eldstad/pull/65",
        "[unused]: /joch/eldstad/pull/66",
        "[External](https://other.example.com/elsewhere)",
        "![Badge](/joch/eldstad/pull/67)",
        "`[Example](/joch/eldstad/pull/68)`",
      ].join("\n\n") });
      if (url === redirected) return Response.json({
        url: "https://other.example.com/final",
        content: "[Link on the redirected site](/after-redirect)",
      });
      if (url === missingPull) return new Response(null, { status: 502 });
      return Response.json({ url, content: "PR detail text." });
    },
  }).find((tool) => tool.type === "function" && tool.name === "read_public_page");
  assert.ok(read?.type === "function");
  const context = new RunContext();
  const open = (url: string) => read.invoke(context, JSON.stringify({ url }));

  const page = await open(listing);
  assert.deepEqual((page as { followableLinks?: string[] }).followableLinks, [pull, missingPull]);
  assert.deepEqual(requests, [listing], "link discovery must not fetch the linked pages");
  assert.deepEqual(await open(pull), { url: pull, text: "PR detail text." });
  await open(redirected);
  for (const url of ["https://github.com/joch/eldstad/pull/64?secret=fixture-blocked",
    "https://github.com/joch/eldstad/pull/66", "https://github.com/joch/eldstad/pull/67", "https://github.com/joch/eldstad/pull/68",
    "https://other.example.com/elsewhere", "https://other.example.com/after-redirect",
    "https://user:fixture-password@github.com/joch/eldstad/pull/63", missingPull]) {
    await open(url);
  }
  assert.deepEqual(requests, [listing, pull, redirected, missingPull]);
  const finished = events.filter(({ type }) => type === "tool_finished").map(({ outcome, page }) => ({ outcome, page }));
  assert.deepEqual(finished[1], { outcome: "succeeded", page: { url: "https://github.com/joch/eldstad/pull/63" } });
  assert.deepEqual(finished[3], { outcome: "blocked", page: { url: "https://github.com", reason: "link_not_allowed" } });
  assert.deepEqual(finished.at(-2), { outcome: "blocked", page: { reason: "invalid_url" } });
  assert.deepEqual(finished.at(-1), { outcome: "failed", page: { url: missingPull, reason: "fetch_failed" } });
  assert.doesNotMatch(JSON.stringify(events), /fixture-(only|blocked|password)/);
});

test("a scheduled OpenAI run traces hosted search and includes clickable links from provider citations", async () => {
  const provider = profiles[0];
  const page = "https://example.com/public-report";
  const events: Omit<ScheduledChannelAgentRunEvent, "id" | "at">[] = [];
  const trace = new AgentRunTrace(async (event) => { events.push(event); });
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, `${provider.baseUrl}/responses`);
    const body = await request.json();
    assert.equal(body.store, false);
    assert.equal(body.max_tool_calls, 3);
    assert.deepEqual(body.tools.map(({ type }: { type: string }) => type), ["web_search"]);
    const message = modelText("The report is public.");
    const response = streamResponse(
      { id: "ws_fixture", type: "web_search_call", status: "completed", action: { type: "search", query: "public report" } },
      { ...message, content: [{ ...message.content[0], annotations: [
        { type: "url_citation", url: page, title: "Public report", start_index: 0, end_index: 20 },
        { type: "url_citation", url: page, title: "Duplicate", start_index: 0, end_index: 20 },
        { type: "url_citation", url: "javascript:alert(1)", title: "Invalid URL", start_index: 0, end_index: 20 },
      ] }] },
    );
    const lifecycle = ["response.web_search_call.in_progress", "response.web_search_call.completed"].map((type, sequence_number) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, item_id: "ws_fixture", output_index: 0, sequence_number })}\n\n`).join("");
    return new Response(lifecycle + await response.text(), { headers: response.headers });
  };
  const answer = await runBuiltInAgent({
    provider, name: "Sales", instructions: "Find the public report.", input: "Find the public report.",
    authorize: async () => {}, signal: new AbortController().signal, web: true, webContext: { requestText: [] }, scheduled: true, trace,
  }, transport);
  assert.equal(answer, `The report is public.\n\nSources\n${page}`);
  assert.deepEqual(events.map(({ type, turn, tool, outcome }) => [type, turn, tool, outcome]), [
    ["model_started", 1, undefined, undefined],
    ["tool_started", 1, "web_search", undefined],
    ["tool_finished", 1, "web_search", "succeeded"],
    ["model_finished", 1, undefined, "succeeded"],
  ]);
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
