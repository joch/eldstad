import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

export const openaiBaseUrl = "https://openai.eldstad.example.test/v1";
export const opperBaseUrl = "https://opper.eldstad.example.test/compat";
export const sampleAnswer = "Fixture sales answer.";
export const connectorUrl = "https://crm.eldstad.example.test/mcp";
export const secondConnectorUrl = "https://billing.eldstad.example.test/mcp";
export const alternateConnectorUrl = "https://crm.eldstad.example.test/other-mcp";
export const publicPage = "https://public.eldstad.example.test/about";
export const connectorAnswer = "Contoso's renewal is in March.";
export const secondConnectorAnswer = "Contoso's billing contact is Dana.";
export const publicPageAnswer = `Contoso builds wind turbines. ${publicPage}`;
const searchUrl = new URL("/v3/tools/web/search", opperBaseUrl).href;
const fetchUrl = new URL("/v3/tools/web/fetch", opperBaseUrl).href;

function streamResponse(request, output) {
  const id = "resp_" + randomUUID().replaceAll("-", "");
  const response = {
    id, object: "response", created_at: 1_700_000_000, model: request.model,
    status: "completed", error: null, incomplete_details: null, output,
    usage: {
      input_tokens: 10, input_tokens_details: { cached_tokens: 0 },
      output_tokens: 7, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 17,
    },
  };
  const event = (type, body, sequence_number) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number, ...body })}\n\n`;
  return new Response(
    event("response.created", { response: { ...response, status: "in_progress", output: [] } }, 0)
    + event("response.output_item.added", { output_index: 0, item: output[0] }, 1)
    + event("response.output_item.done", { output_index: 0, item: output[0] }, 2)
    + event("response.completed", { response }, 3),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

if (process.env.ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN) {
  const originalFetch = globalThis.fetch;
  const providers = [
    { baseUrl: openaiBaseUrl, key: process.env.OPENAI_API_KEY, models: ["fixture-openai-tools", "fixture-model", "fixture-model"] },
    { baseUrl: opperBaseUrl, key: process.env.OPPER_API_KEY, models: ["fixture/model-zeta", "fixture/model-alpha"] },
  ];
  const failed = new Set();
  const connectorEndpoints = new Map([
    [connectorUrl, { token: process.env.ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN, answer: connectorAnswer }],
    [secondConnectorUrl, { token: process.env.ELDSTAD_AGENT_FIXTURE_SECOND_CONNECTOR_TOKEN, answer: secondConnectorAnswer }],
    [alternateConnectorUrl, {}],
  ]);
  const pendingConnectorCalls = new Set();
  globalThis.fetch = async (input, options) => {
    const request = new Request(input, options);
    const url = new URL(request.url);
    if (url.href === searchUrl) {
      assert.ok(request.headers.get("Authorization") === `Bearer ${process.env.OPPER_API_KEY}`,
        "Opper search receives the configured provider key");
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      assert.equal((await request.json()).query, "Contoso official company profile");
      return Response.json({ results: [{ title: "About Contoso", url: publicPage, snippet: "Contoso profile" }] });
    }
    if (url.href === fetchUrl) {
      assert.ok(request.headers.get("Authorization") === `Bearer ${process.env.OPPER_API_KEY}`,
        "Opper page fetch receives the configured provider key");
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      const { url: target, max_chars } = await request.json();
      assert.equal(target, publicPage);
      assert.ok(Number.isInteger(max_chars) && max_chars > 0, "fetched page size must be bounded");
      return Response.json({ url: publicPage, title: "About Contoso", content: "Contoso builds wind turbines." });
    }
    assert.notEqual(url.href, publicPage, "Eldstad must let the provider fetch public pages");
    assert.notEqual(url.hostname, "api.opper.ai", "fixture requests must use the configured Opper endpoint");
    const endpoint = connectorEndpoints.get(url.href);
    if (endpoint) {
      const authorization = endpoint.token ? `Bearer ${endpoint.token}` : null;
      if (request.headers.get("Authorization") !== authorization) return new Response(null, { status: 401 });
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      const message = await request.json();
      const respond = (result) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") return respond({
        protocolVersion: message.params.protocolVersion, serverInfo: { name: "Fixture CRM", version: "1.0.0" },
        capabilities: { tools: {} },
      });
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (message.method === "tools/list") return respond({ tools: [
        { name: "customer_lookup", title: "Look up a customer", description: "Read a customer record.",
          inputSchema: { type: "object", properties: { customer: { type: "string" } }, required: ["customer"] },
          annotations: { readOnlyHint: true } },
        { name: "customer_update", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
        { name: "customer_import", inputSchema: { type: "object" } },
        { name: "customer_delete", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
        { name: "customer_reset", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: true } },
      ] });
      assert.equal(message.method, "tools/call");
      assert.ok(pendingConnectorCalls.delete(url.href), "only an authorized model tool call invokes its MCP endpoint");
      assert.deepEqual(message.params, { name: "customer_lookup", arguments: { customer: "Contoso" } });
      return respond({ content: [{ type: "text", text: endpoint.answer }] });
    }
    const provider = providers.find(({ baseUrl }) => url.href === `${baseUrl}/responses` || url.href === `${baseUrl}/models`);
    if (!provider) return originalFetch(input, options);
    const { baseUrl, key, models } = provider;
    assert.ok(key, "the server must not call an unconfigured provider");
    assert.ok(request.headers.get("Authorization") === `Bearer ${key}`, "each provider receives its own environment key");
    if (url.href === `${baseUrl}/models`) {
      assert.equal(request.method, "GET");
      return Response.json({ object: "list", data: models.map((id) => ({
        id, object: "model", created: 1_700_000_000, owned_by: "fixture",
      })) });
    }
    assert.equal(request.method, "POST");
    const body = await request.json();
    assert.equal(body.store, false, "Eldstad owns conversation state");
    assert.equal(body.stream, true, "the SDK requests a stream");
    assert.equal(body.previous_response_id, undefined);
    const transcript = JSON.stringify(body.input);
    if (transcript.includes("fixture retry") && !failed.has(transcript)) {
      failed.add(transcript);
      return Response.json({ error: { message: "Fixture service is temporarily unavailable." } }, { status: 503 });
    }
    if (transcript.includes("fixture hold")) await wait(25_000, undefined, { signal: request.signal });

    const toolResults = Array.isArray(body.input) ? body.input.filter(({ type }) => type === "function_call_output") : [];
    const toolResult = toolResults.at(-1);
    const probe = body.tools?.some(({ name }) => name === "connection_check");
    const connector = transcript.includes("fixture connector lookup");
    const web = transcript.includes("fixture public source");
    const connectorAliases = ["connector_1", "connector_2_1"];
    if (transcript.includes("fixture two agents")) {
      const availableTools = body.instructions.includes("Help with sales questions.") ? connectorAliases : [];
      assert.deepEqual((body.tools ?? []).map(({ name }) => name).sort(), availableTools,
        "each agent receives only its own tools");
    }
    if (web) assert.equal(baseUrl, opperBaseUrl, "the web fixture runs through the Opper model endpoint");
    const expectedTool = probe ? { name: "connection_check", arguments: { value: "eldstad" } } :
      connector && toolResults.length < connectorAliases.length
        ? { name: connectorAliases[toolResults.length], arguments: { customer: "Contoso" } } :
      web && toolResults.length === 0 ? { name: "search_public_web", arguments: { query: "Contoso official company profile" } } :
      web && toolResults.length === 1 ? { name: "read_public_page", arguments: { url: publicPage } } : undefined;
    let answer = sampleAnswer;
    if (toolResult) {
      if (probe) answer = "eldstad-connected";
      if (connector && toolResults.length === 2) {
        assert.ok(JSON.stringify(toolResults[0].output).includes(connectorAnswer));
        assert.ok(JSON.stringify(toolResults[1].output).includes(secondConnectorAnswer));
        answer = `${connectorAnswer} ${secondConnectorAnswer}`;
      }
      if (web && toolResults.length === 2) {
        assert.match(JSON.stringify(toolResult.output), /Contoso builds wind turbines/);
        answer = publicPageAnswer;
      }
    }
    if (expectedTool && (!toolResult || web || connector)) {
      const availableTools = web ? ["read_public_page", "search_public_web"] : connector ? connectorAliases : [expectedTool.name];
      assert.deepEqual(body.tools.map(({ name }) => name).sort(), availableTools);
      if (web && toolResult) assert.match(JSON.stringify(toolResult.output), /About Contoso/);
      if (connector) pendingConnectorCalls.add(toolResults.length === 0 ? connectorUrl : secondConnectorUrl);
      return streamResponse(body, [{
        type: "function_call", id: `fc_fixture_${toolResults.length}`, call_id: `call_fixture_${toolResults.length}`, status: "completed",
        name: expectedTool.name, arguments: JSON.stringify(expectedTool.arguments),
      }]);
    }
    return streamResponse(body, [{
      type: "message", id: "msg_" + randomUUID().replaceAll("-", ""), role: "assistant", status: "completed",
      content: [{ type: "output_text", text: answer, annotations: [] }],
    }]);
  };
}
