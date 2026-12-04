import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createConnectorOAuthFixture, oauthAnswer, oauthRefreshedAnswer, oauthServer } from "./built-in-agent-oauth-fixture.mjs";

export const openaiBaseUrl = "https://openai.eldstad.example.test/v1";
export const opperBaseUrl = "https://opper.eldstad.example.test/compat";
export const sampleAnswer = "Fixture sales answer.";
export const listeningFixtures = {
  previous: "Contoso renewed on Tuesday.",
  root: "Does anyone know when Contoso renewed?",
  older: "Can we double-check that?",
  followUp: "Could anyone share the date again?",
  quiet: "Thanks, that's sorted.",
  malformed: "Check that an invalid provider reply stays private.",
  revoke: "Check a listening reply while the option is being turned off.",
  rootReply: "Contoso renewed on Tuesday, according to the note above.",
  threadReply: "The renewal was on Tuesday.",
  editOriginal: "The fixture owner is unknown.",
  editUpdated: "Correction: the fixture owner is Riley.",
  editReply: "Thanks for the correction. Riley owns the fixture.",
  reactionRemovedReply: "The eye reaction was removed.",
};
export const memberJoinFixtures = {
  react: "React with 🎉 for new members.",
  both: "Welcome the member in a reply and react with 🙌🏽.",
  silent: "Stay silent when someone joins.",
  reply: "Welcome to the workspace, Welcomed!",
};
export const scheduledPreviewPages = {
  source: "https://public.eldstad.example.test/releases/index?key=fixture-page-query",
  pull: "https://public.eldstad.example.test/releases/pull/42?key=fixture-page-query",
  blocked: "https://other-public.eldstad.example.test/releases/unlisted-fixture-path?key=fixture-page-query",
  failed: "https://public.eldstad.example.test/releases/pull/99?key=fixture-page-query",
  detail: "Synthetic PR detail: clarify the scheduled digest footer.",
};
export const scheduledChannelFixture = {
  instructions: "Write concise reports for the channel.",
  prompt: "Summarize the latest Eldstad repository changes for the channel.",
  topic: "Prioritize the changes that affect people using the workspace.",
  connector: "https://git.eldstad.example.test/mcp",
  commit: "Add the daily channel agent schedule",
  digest: "Daily Eldstad digest: Add the daily channel agent schedule.",
  release: {
    prompt: "Summarize repository changes that affect the release process.",
    topic: "Prioritize the changes that affect release operators.",
    digest: "Eldstad release notes: Add the daily channel agent schedule.",
  },
  exhausted: {
    prompt: "Use the synthetic repository lookup until the model turn limit.",
    timeoutPrompt: "Wait for the synthetic repository lookup until the run times out.",
    topic: "Use the private turn-limit fixture notes.",
  },
  restart: {
    prompt: "Publish the synthetic repository digest after a worker restart.",
    topic: "Retain the workspace notes across the restart.",
    digest: "Eldstad restart digest: Add the daily channel agent schedule.",
  },
  preview: {
    prompt: "Publish the normal digest for this workspace.",
    testPrompt: "Preview the new digest format for the channel owner.",
    topic: "Include the channel's synthetic release notes.",
    digest: "Original scheduled digest: Add the daily channel agent schedule.",
    testDigest: "Private test digest: Daily schedules are available.",
  },
};
export const connectorUrl = "https://crm.eldstad.example.test/mcp";
export const secondConnectorUrl = "https://billing.eldstad.example.test/mcp";
export const alternateConnectorUrl = "https://crm.eldstad.example.test/other-mcp";
export const publicPage = "https://public.eldstad.example.test/about";
export const connectorAnswer = "Contoso's renewal is in March.";
export const secondConnectorAnswer = "Contoso's billing contact is Dana.";
export const publicPageAnswer = `Contoso builds wind turbines. ${publicPage}`;
export const personalAgentModel = "fixture-personal";
export const privateBeacon = "beacon confidential source is Cedar";
export const publicBeacon = "beacon shared source is Pine";
export const personalDraft = "I’ll check Pine and post the result here.";
export const personalHistoryQuestion = "Turn your previous answer about the beacon into an editable draft";
export const personalHistoryRevoked = "Check whether the inaccessible exchange was excluded";
export const personalStopQuestion = "Wait for the personal run Stop test";
export const personalRetryQuestion = "Recover from a temporary personal run error";
export const askAgentContextQuestion = "What does the selected test message say?";
export const askAgentDraftQuestion = "Turn your answer in this thread into a draft";
export const askAgentReviseQuestion = "Revise the draft for this attached thread";
export const askAgentSelectedText = "The selected fixture message says Alder.";
export const askAgentAnswer = "The selected message says Alder.";
export const writingDraftQuestion = "Create the fixture thread reply draft for";
export const writingDraftRevise = "Revise the fixture writing draft";
export const writingDraftConflict = "Hold the fixture writing draft revision";
export const writingDraftIndependent = "Create a separate fixture writing draft";
export const personalConnectorQuestion = "Look up Contoso's renewal with my MCP server";
export const personalOAuthQuestion = "Look up Contoso's seats with my OAuth MCP server";
export const personalDisconnectQuestion = "Check my MCP connection while answering about Contoso";
export const writeQuestion = "Apply the synthetic review label in the MCP fixture";
export const workflowWritePrompt = "Apply the review label to the account from the workflow form.";
export const writeArguments = { customer: "Contoso", label: "reviewed-synthetic" };
export const writeAnswer = "The synthetic label was applied.";
export const draftConnectorUrl = "https://mail.eldstad.example.test/mcp";
export const editDraftQuestion = "Prepare the synthetic email fixture draft";
export const fixtureMessage = {
  to: ["original@example.test"], subject: "Pilot update", body: "Here is the first draft.", account: "fixture-account",
};
export const fixtureDraftSent = "The synthetic email was sent to the local fixture.";
export const contextFixtures = {
  root: "@sales fixture prompt context with a root request",
  reply: "@sales fixture prompt context with a thread request",
};
export const steeringFixtures = {
  running: {
    request: "fixture steering before a terminal reply",
    followUp: "put the renewal date first",
    answer: "Steered sales answer starts with the renewal date.",
  },
  queued: {
    request: "fixture steering before a queued run",
    followUp: "put the billing contact first",
    beforeEdit: "put the original title first",
    deleted: "include this discarded request",
    answer: "Steered sales answer starts with the billing contact.",
  },
  tool: {
    request: "fixture steering before the next model step",
    followUp: "include the customer's renewal month",
    answer: "Steered sales answer uses the CRM lookup.",
  },
};
const searchUrl = new URL("/v3/tools/web/search", opperBaseUrl).href;
const fetchUrl = new URL("/v3/tools/web/fetch", opperBaseUrl).href;

export async function waitForSteeringSignal(directory, name, signal = AbortSignal.timeout(8_000)) {
  for (;;) {
    signal.throwIfAborted();
    try {
      await access(join(directory, name));
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await wait(20, undefined, { signal });
  }
}

function userTexts(input) {
  if (typeof input === "string") return [input];
  return input.filter(({ role }) => role === "user").flatMap(({ content }) =>
    typeof content === "string" ? [content] : content.filter(({ type }) => type === "input_text").map(({ text }) => text));
}

function steeringCase(input) {
  const [original, ...updates] = userTexts(input);
  if (!original?.startsWith("{")) return undefined;
  const { request } = JSON.parse(original);
  const match = Object.entries(steeringFixtures).find(([, fixture]) => request?.body === `@sales ${fixture.request}`);
  if (!match) return undefined;
  const [kind, fixture] = match;
  const steeringPrefix = "Follow-up instructions from the requester, oldest first:\n";
  const followUps = updates.flatMap((text) => text.startsWith(steeringPrefix) ? JSON.parse(text.slice(steeringPrefix.length)) : []);
  if (kind === "queued") {
    assert.ok(updates.every((text) => !text.includes(fixture.beforeEdit) && !text.includes(fixture.deleted)),
      "the model receives the current steering message bodies");
  }
  const steering = followUps.find((message) => message.body === `@sales ${fixture.followUp}`);
  if (steering) {
    assert.deepEqual(steering.author, { name: "Requester", kind: "person" });
    assert.match(steering.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    if (kind === "queued") assert.ok(steering.editedAt, "edited steering keeps its original and edited timestamps");
  }
  return { kind, answer: fixture.answer, updated: Boolean(steering) };
}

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

function personalResponse(request, context) {
  assert.ok(context?.question, "the personal request includes its question");
  const tools = (request.tools ?? []).map(({ name }) => name);
  let text;
  if (context.conversation) {
    assert.deepEqual(tools, [], "channel drafts have no workspace search or external tools");
    assert.match(JSON.stringify(context.messages), new RegExp(publicBeacon));
    assert.ok(!JSON.stringify(context).includes(privateBeacon) && context.previousMessages === undefined,
      "channel drafts use only the destination conversation");
    text = personalDraft;
  } else if (context.scheduledTask) {
    assert.deepEqual(tools, ["search_eldstad_messages"]);
    assert.equal(context.previousMessages, undefined);
    assert.ok(context.lookBackSince);
    assert.match(JSON.stringify(context.recentMessages), new RegExp(privateBeacon));
    assert.ok(!JSON.stringify(context).includes(publicBeacon), "a scoped schedule receives no messages from other channels");
    const toolResult = request.input.find(({ type }) => type === "function_call_output");
    if (!toolResult) return streamResponse(request, [{ type: "function_call", id: "fc_scheduled_fixture",
      call_id: "call_scheduled_fixture", status: "completed", name: "search_eldstad_messages", arguments: '{"query":"beacon"}' }]);
    assert.match(JSON.stringify(toolResult.output), new RegExp(privateBeacon));
    assert.ok(!JSON.stringify(toolResult.output).includes(publicBeacon), "search also respects the selected channel");
    const beacon = context.recentMessages.find(({ body }) => body.includes(privateBeacon));
    text = `Cedar is the private beacon. [${beacon.source}]`;
  } else {
    assert.deepEqual(tools, ["search_eldstad_messages", "write_draft"]);
    const toolResult = request.input.find(({ type }) => type === "function_call_output");
    if (!toolResult) return streamResponse(request, [{ type: "function_call", id: "fc_personal_fixture",
      call_id: "call_personal_fixture", status: "completed", name: "search_eldstad_messages", arguments: '{"query":"beacon"}' }]);
    const contextResult = JSON.stringify(toolResult.output);
    assert.match(contextResult, new RegExp(publicBeacon));
    text = contextResult.includes(privateBeacon) ? "Cedar and Pine are the beacons. [1] [2]" : "Pine is the beacon. [1]";
  }
  return streamResponse(request, [{
    type: "message", id: "msg_" + randomUUID().replaceAll("-", ""), role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }]);
}

if (process.env.ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN) {
  const originalFetch = globalThis.fetch;
  const providers = [
    { baseUrl: openaiBaseUrl, key: process.env.OPENAI_API_KEY, models: ["fixture-openai-tools", "fixture-model", "fixture-model"] },
    { baseUrl: opperBaseUrl, key: process.env.OPPER_API_KEY, models: ["fixture/model-zeta", "fixture/model-alpha"] },
  ];
  const failedRetries = new Set();
  const connectorEndpoints = new Map([
    [connectorUrl, { token: process.env.ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN, answer: connectorAnswer }],
    [secondConnectorUrl, { token: process.env.ELDSTAD_AGENT_FIXTURE_SECOND_CONNECTOR_TOKEN, answer: secondConnectorAnswer }],
    [alternateConnectorUrl, {}],
    [draftConnectorUrl, { token: process.env.ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN, mail: true }],
    [scheduledChannelFixture.connector, { token: process.env.ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN, repository: true }],
  ]);
  const pendingConnectorCalls = new Set();
  const oauth = createConnectorOAuthFixture(process.env.BETTER_AUTH_URL);
  const steeringDirectory = process.env.ELDSTAD_AGENT_FIXTURE_STEERING_DIR;
  let steeringToolPrefix;
  async function holdSteeringRequest(name, request) {
    assert.ok(steeringDirectory);
    await writeFile(join(steeringDirectory, `${name}-arrived`), "");
    await waitForSteeringSignal(steeringDirectory, `${name}-released`,
      AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
  }
  globalThis.fetch = async (input, options) => {
    const request = new Request(input, options);
    const url = new URL(request.url);
    const oauthResponse = await oauth.authorizationRequest(request);
    if (oauthResponse) return oauthResponse;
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
      assert.ok(Number.isInteger(max_chars) && max_chars > 0, "fetched page size must be bounded");
      if (target === scheduledPreviewPages.source) return Response.json({ url: target, content: [
        "Improve the digest footer (#42)",
        "[PR 99](./pull/99?key=fixture-page-query)",
      ].join("\n\n") });
      if (target === scheduledPreviewPages.pull) return Response.json({ url: target, content: scheduledPreviewPages.detail });
      if (target === scheduledPreviewPages.failed) return new Response(null, { status: 502 });
      assert.equal(target, publicPage);
      return Response.json({ url: publicPage, title: "About Contoso", content: "Contoso builds wind turbines." });
    }
    assert.notEqual(url.href, publicPage, "Eldstad must let the provider fetch public pages");
    assert.notEqual(url.hostname, "api.opper.ai", "fixture requests must use the configured Opper endpoint");
    const oauthAccess = url.href === oauthServer ? oauth.accessToken(request) : undefined;
    if (url.href === oauthServer && !oauthAccess) return oauth.challenge();
    const endpoint = oauthAccess
      ? { answer: oauthAccess.refreshed ? oauthRefreshedAnswer : oauthAnswer }
      : connectorEndpoints.get(url.href);
    if (endpoint) {
      const authorization = endpoint.token ? `Bearer ${endpoint.token}` : null;
      if (!oauthAccess && request.headers.get("Authorization") !== authorization) return new Response(null, { status: 401 });
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      const message = await request.json();
      const respond = (result) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") return respond({
        protocolVersion: message.params.protocolVersion, serverInfo: { name: "Fixture CRM", version: "1.0.0" },
        capabilities: { tools: {} },
      });
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (endpoint.repository) {
        if (message.method === "tools/list") return respond({ tools: [
          { name: "list_commits", description: "Read recent changes in the synthetic repository.", annotations: { readOnlyHint: true },
            inputSchema: { type: "object", properties: { repository: { type: "string" } }, required: ["repository"] } },
          { name: "create_issue", description: "Write to the synthetic repository.", annotations: { readOnlyHint: false },
            inputSchema: { type: "object" } },
        ] });
        assert.equal(message.method, "tools/call");
        assert.ok(pendingConnectorCalls.delete(url.href));
        assert.deepEqual(message.params, { name: "list_commits", arguments: { repository: "joch/eldstad" } });
        return respond({ content: [{ type: "text", text: scheduledChannelFixture.commit }] });
      }
      if (endpoint.mail) {
        if (message.method === "tools/list") return respond({ tools: [{
          name: "send_email", description: "Send a synthetic email to the test fixture.",
          annotations: { readOnlyHint: false, destructiveHint: false },
          inputSchema: { type: "object", properties: {
            to: { type: "array", items: { type: "string", format: "email" }, minItems: 1 },
            subject: { type: "string", maxLength: 120 },
            body: { type: "string", minLength: 1, maxLength: 4000 },
            account: { type: "string" },
          }, required: ["to", "subject", "body", "account"], additionalProperties: false },
        }] });
        assert.equal(message.method, "tools/call");
        assert.equal(message.params.name, "send_email");
        assert.equal(message.params.arguments.account, fixtureMessage.account);
        await writeFile(join(steeringDirectory, "approved-email"), JSON.stringify(message.params.arguments) + "\n", { flag: "a" });
        return respond({ content: [{ type: "text", text: fixtureDraftSent }] });
      }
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
      if (message.params.name === "customer_update") {
        assert.deepEqual(message.params.arguments, writeArguments);
        assert.ok(steeringDirectory);
        await writeFile(join(steeringDirectory, "approved-write"), JSON.stringify(message.params.arguments) + "\n", { flag: "a" });
        return respond({ content: [{ type: "text", text: writeAnswer }] });
      }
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
    const [initialInput] = userTexts(body.input);
    const context = initialInput?.startsWith("{") ? JSON.parse(initialInput) : undefined;
    if (context?.scheduledFor && body.instructions.includes(scheduledChannelFixture.instructions)) {
      const reports = {
        "daily-digests": scheduledChannelFixture,
        "release-digests": scheduledChannelFixture.release,
        "exhausted-digests": scheduledChannelFixture.exhausted,
        "restart-digests": scheduledChannelFixture.restart,
        "preview-digests": scheduledChannelFixture.preview,
      };
      const report = reports[context.channel.name];
      assert.ok(report, `Unexpected scheduled channel ${context.channel.name}`);
      const otherTopics = Object.values(reports).filter((entry) => entry !== report).map(({ topic }) => topic);
      const preview = report === scheduledChannelFixture.preview && context.task === report.testPrompt;
      const exhausted = report === scheduledChannelFixture.exhausted;
      const timeout = exhausted && context.task === report.timeoutPrompt;
      if (!timeout) assert.equal(context.task, preview ? report.testPrompt : report.prompt);
      assert.ok(context.recentMessages.some(({ body }) => body === report.topic));
      assert.ok(!context.recentMessages.some(({ body }) => [privateBeacon, ...otherTopics].includes(body)));
      assert.equal(context.thread, undefined);
      assert.equal(context.threadUrl, undefined);
      assert.match(context.scheduledFor, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
      assert.ok(Date.parse(context.currentTime.timestamp) >= Date.parse(context.scheduledFor));
      assert.equal(context.currentTime.timezone, "Europe/Stockholm");
      const lookup = body.tools.find(({ description }) => /Read-only tool list_commits/.test(description));
      assert.ok(lookup);
      assert.deepEqual(body.tools.map(({ name }) => name).sort(),
        preview ? [lookup.name, "read_public_page", "search_public_web"].sort() : [lookup.name]);
      const results = body.input.filter(({ type }) => type === "function_call_output");
      if (results.length) assert.ok(JSON.stringify(results[0].output).includes(scheduledChannelFixture.commit));
      if (!results.length && exhausted) {
        await holdSteeringRequest(timeout ? "channel-digest-timeout" : "channel-digest-turn-limit", request);
      }
      if (!results.length || exhausted) {
        const id = randomUUID().replaceAll("-", "");
        pendingConnectorCalls.add(scheduledChannelFixture.connector);
        return streamResponse(body, [{ type: "function_call", id: `fc_${id}`, call_id: `call_${id}`,
          status: "completed", name: lookup.name, arguments: JSON.stringify({ repository: "joch/eldstad" }) }]);
      }
      if (preview) {
        assert.equal(baseUrl, opperBaseUrl, "page reads use Opper's model configuration");
        const { source, pull, blocked, failed, detail } = scheduledPreviewPages;
        assert.ok(body.instructions.includes(`Read ${source}.`), "the source is named in the saved instructions");
        assert.ok(!context.task.includes(source), "the scheduled task does not also name the source");
        if (results.length >= 2) {
          const firstPage = JSON.stringify(results[1].output);
          assert.ok(firstPage.includes("(#42)"), "the first page names the PR by number");
          assert.ok(!firstPage.includes(pull), "the first page does not expose a URL for that PR");
          assert.ok(firstPage.includes(failed), "the first page still exposes its absolute followable link");
        }
        if (results.length >= 3) assert.ok(JSON.stringify(results[2].output).includes(detail));
        const nextPage = [source, pull, blocked, failed][results.length - 1];
        if (nextPage) return streamResponse(body, [{ type: "function_call", id: `fc_preview_${results.length}`,
          call_id: `call_preview_${results.length}`, status: "completed", name: "read_public_page",
          arguments: JSON.stringify({ url: nextPage }) }]);
      }
      const repeat = context.lastSucceededFor != null;
      if (repeat) assert.ok(Date.parse(context.lastSucceededFor) < Date.parse(context.scheduledFor));
      if (report === scheduledChannelFixture) await holdSteeringRequest(repeat ? "channel-digest-repeat" : "channel-digest-first", request);
      if (report === scheduledChannelFixture.restart) await holdSteeringRequest("channel-digest-restart", request);
      if (preview) await holdSteeringRequest("channel-digest-preview", request);
      return streamResponse(body, [{ type: "message", id: "msg_scheduled_digest", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: preview ? report.testDigest : report.digest, annotations: [] }] }]);
    }
    if (context?.instructions && typeof context.body === "string" && body.instructions.includes("Revise the draft")) {
      assert.deepEqual(body.tools ?? [], [], "a draft revision must have no tools");
      assert.deepEqual(Object.keys(context).sort(), ["body", "instructions", "subject"]);
      const output = JSON.stringify({ body: "Revised: " + context.body, subject: "Revised: " + context.subject });
      return streamResponse(body, [{
        type: "message", id: "msg_" + randomUUID().replaceAll("-", ""), role: "assistant", status: "completed",
        content: [{ type: "output_text", text: output, annotations: [] }],
      }]);
    }
    if (context?.event?.type !== "member_join" && Object.values(listeningFixtures).includes(context?.event?.message?.body)) {
      assert.deepEqual(body.tools, [], "listening never receives web or MCP tools");
      assert.match(body.instructions, /Nobody explicitly invoked you/);
      assert.match(body.instructions, /Help with sales questions/);
      const { event } = context;
      assert.equal(event.message.author.kind, "person");
      let action = { reply: null, reaction: null };
      if (event.message.body === listeningFixtures.root) {
        assert.equal(event.type, "channel_message");
        assert.ok(context.precedingMessages.some(({ body }) => body === listeningFixtures.previous));
        action.reply = listeningFixtures.rootReply;
      }
      if (event.message.body === listeningFixtures.followUp) {
        assert.equal(event.type, "thread_reply");
        assert.equal(context.thread.body, listeningFixtures.root);
        assert.ok(context.precedingMessages.some(({ body }) => body === listeningFixtures.older));
        action.reply = listeningFixtures.threadReply;
      }
      if (event.message.body === listeningFixtures.revoke) {
        await holdSteeringRequest("listening-revoke", request);
        action.reply = listeningFixtures.rootReply;
      }
      if (event.type === "message_edit") {
        assert.equal(event.editVersion, 1);
        assert.equal(event.message.body, listeningFixtures.editUpdated);
        action.reply = listeningFixtures.editReply;
      }
      if (event.type === "reaction") {
        assert.equal(event.actorName, "Requester");
        assert.equal(event.emoji, "👀");
        action = { reply: event.added ? null : listeningFixtures.reactionRemovedReply, reaction: "🎈" };
      }
      const text = event.message.body === listeningFixtures.malformed ? "This output is missing the required JSON structure."
        : JSON.stringify(action);
      return streamResponse(body, [{ type: "message", id: "msg_listening_fixture", role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }] }]);
    }
    if (context?.event?.type === "member_join") {
      assert.deepEqual(body.tools, [], "join runs never receive web or MCP tools");
      assert.deepEqual(Object.keys(context).sort(), ["channel", "currentTime", "event", "threadUrl"]);
      assert.equal(context.channel.name, "welcome-joins");
      const { memberName, message } = context.event;
      assert.equal(message.body, `${memberName} joined the workspace.`);
      assert.equal(message.author.kind, "system");

      let action;
      if (body.instructions.includes(memberJoinFixtures.react)) {
        if (memberName === "Holdwelcome") await holdSteeringRequest("member-join-revoke", request);
        action = { reply: null, reaction: "🎉" };
      } else if (body.instructions.includes(memberJoinFixtures.both)) {
        action = { reply: memberJoinFixtures.reply, reaction: "🙌🏽" };
      } else {
        assert.ok(body.instructions.includes(memberJoinFixtures.silent), "the provider receives the agent's configured instructions");
        action = { reply: null, reaction: null };
      }
      return streamResponse(body, [{ type: "message", id: "msg_join_fixture", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: JSON.stringify(action), annotations: [] }] }]);
    }
    if (context?.question === editDraftQuestion || context?.request?.body?.endsWith(editDraftQuestion)) {
      const result = body.input.find(({ type }) => type === "function_call_output");
      if (!result) {
        const send = body.tools.find(({ description }) => description?.includes("send_email"));
        assert.ok(send);
        return streamResponse(body, [{ type: "function_call", id: "fc_email_fixture", call_id: "call_email_fixture",
          status: "completed", name: send.name, arguments: JSON.stringify(fixtureMessage) }]);
      }
      const text = JSON.stringify(result.output).includes(fixtureDraftSent) ? fixtureDraftSent : "The draft was not sent.";
      return streamResponse(body, [{
        type: "message", id: "msg_" + randomUUID().replaceAll("-", ""), role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      }]);
    }
    if (context?.workflow?.prompt === workflowWritePrompt) {
      assert.equal(context.workflow.label, "Log sales follow-up");
      assert.deepEqual(context.workflow.fields.map(({ label, value }) => ({ label, value })), [
        { label: "Account", value: "Contoso" }, { label: "Outcome", value: "Reviewed" },
      ]);
      assert.equal(context.request.author.kind, "person");
      assert.ok(body.instructions.includes("Handle sales workflow requests."));
      assert.ok(!context.request.body.includes(workflowWritePrompt));
    }
    if (context?.question === writeQuestion || context?.request?.body?.endsWith(writeQuestion) || context?.workflow?.prompt === workflowWritePrompt) {
      const result = body.input.find(({ type }) => type === "function_call_output");
      if (!result) {
        const writeTool = body.tools.find(({ description }) => description?.includes("customer_update"));
        assert.ok(writeTool, "automatic discovery exposes the write tool");
        return streamResponse(body, [{ type: "function_call", id: "fc_write_fixture", call_id: "call_write_fixture",
          status: "completed", name: writeTool.name, arguments: JSON.stringify(writeArguments) }]);
      }
      const answer = JSON.stringify(result.output).includes(writeAnswer) ? writeAnswer : "The synthetic action did not run.";
      return streamResponse(body, [{ type: "message", id: "msg_" + randomUUID().replaceAll("-", ""),
        role: "assistant", status: "completed", content: [{ type: "output_text", text: answer, annotations: [] }] }]);
    }
    if (body.model === personalAgentModel) {
      if ([askAgentContextQuestion, askAgentDraftQuestion, askAgentReviseQuestion].includes(context?.question)) {
        assert.ok(context.conversation && context.messages.length <= 16);
        assert.ok(!JSON.stringify(context).includes(privateBeacon), "the attached thread never includes unrelated private Agent history");
        const toolNames = body.tools.map(({ name }) => name);
        assert.ok(toolNames.includes("write_draft") && !toolNames.includes("search_eldstad_messages"));
        if (context.question === askAgentContextQuestion) {
          assert.deepEqual(context.messages.filter(({ selected }) => selected).map(({ body }) => body), [askAgentSelectedText]);
        } else {
          assert.ok(context.previousMessages.some(({ author, body }) => author.kind === "agent" && body === askAgentAnswer));
          const result = body.input.find(({ type }) => type === "function_call_output");
          if (!result) {
            const text = context.writingDraft ? `Revised: ${context.writingDraft.text}` : "Thanks for confirming Alder.";
            return streamResponse(body, [{ type: "function_call", id: "fc_attached_draft", call_id: "call_attached_draft",
              status: "completed", name: "write_draft", arguments: JSON.stringify({ title: "Alder reply", text,
                thread: context.replyThread ?? null, newDraft: false }) }]);
          }
          assert.match(JSON.stringify(result.output), /Draft text accepted/);
        }
        return streamResponse(body, [{ type: "message", id: "msg_attached_thread", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: askAgentAnswer, annotations: [] }] }]);
      }
      if (context?.question === personalStopQuestion) await holdSteeringRequest("personal-stop", request);
      if (context?.question === personalRetryQuestion && !failedRetries.has(personalRetryQuestion)) {
        failedRetries.add(personalRetryQuestion);
        return Response.json({ error: { message: "Fixture service is temporarily unavailable." } }, { status: 503 });
      }
      if (context?.question === personalHistoryQuestion) {
        const priorAnswer = context.previousMessages?.at(-1);
        assert.equal(priorAnswer?.author.kind, "agent");
        assert.match(priorAnswer.body, /Cedar and Pine are the beacons/);
        assert.ok(context.previousMessages.some(({ author, body }) => author.kind === "person" && body === "What are the beacons?"));
        assert.ok(context.previousSources.some(({ body }) => body === privateBeacon));
        const result = body.input.find(({ type }) => type === "function_call_output");
        if (!result) return streamResponse(body, [{ type: "function_call", id: "fc_history_draft", call_id: "call_history_draft",
          status: "completed", name: "write_draft", arguments: JSON.stringify({ title: "Beacon reply",
            text: "We found Cedar and Pine.", newDraft: true, thread: null }) }]);
        return streamResponse(body, [{ type: "message", id: "msg_history_draft", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: priorAnswer.body, annotations: [] }] }]);
      }
      if (context?.question === personalHistoryRevoked) {
        assert.doesNotMatch(JSON.stringify([context.previousMessages, context.previousSources]), /Cedar/);
      }
      if (context?.question?.startsWith(writingDraftQuestion)
        || [writingDraftRevise, writingDraftConflict, writingDraftIndependent].includes(context?.question)) {
        const edited = context.writingDraft;
        const independent = context.question === writingDraftIndependent;
        assert.ok(body.tools.some(({ name }) => name === "write_draft"));
        const result = body.input.find(({ type }) => type === "function_call_output");
        if (!result) {
          if (context.question === writingDraftConflict) await holdSteeringRequest("writing-draft-conflict", request);
          const candidate = {
            title: independent ? "Separate note" : "Pilot update",
            text: independent ? "A separate note." : edited ? `Revised: ${edited.text}` : "Here is the pilot update.",
            thread: independent ? null : context.replyThread ?? null,
            newDraft: independent,
          };
          return streamResponse(body, [{ type: "function_call", id: "fc_writing_draft", call_id: "call_writing_draft",
            status: "completed", name: "write_draft", arguments: JSON.stringify(candidate) }]);
        }
        assert.match(JSON.stringify(result.output), /Draft text accepted/);
        return streamResponse(body, [{ type: "message", id: "msg_writing_draft", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: edited && !independent ? "I revised the draft." : "I wrote the draft.", annotations: [] }] }]);
      }
      if (context?.question === "Suggest a reply privately") await holdSteeringRequest("personal-draft", request);
      if (context?.question === "Check beacon access during this run"
        && body.input.some(({ type }) => type === "function_call_output")) await holdSteeringRequest("personal-revoke", request);
      if ([personalConnectorQuestion, personalOAuthQuestion, personalDisconnectQuestion].includes(context?.question)) {
        assert.deepEqual(body.tools.map(({ name }) => name), ["search_eldstad_messages", "write_draft", "connector_1"]);
        const oauthLookup = context.question === personalOAuthQuestion;
        const result = body.input.find(({ type }) => type === "function_call_output");
        if (!result) {
          pendingConnectorCalls.add(oauthLookup ? oauthServer : connectorUrl);
          return streamResponse(body, [{ type: "function_call", id: "fc_personal_mcp_fixture",
            call_id: "call_personal_mcp_fixture", status: "completed", name: "connector_1", arguments: '{"customer":"Contoso"}' }]);
        }
        const answer = oauthLookup ? oauthRefreshedAnswer : connectorAnswer;
        assert.ok(JSON.stringify(result.output).includes(answer));
        if (context.question === personalDisconnectQuestion) await holdSteeringRequest("personal-mcp-disconnect", request);
        return streamResponse(body, [{
          type: "message", id: "msg_" + randomUUID().replaceAll("-", ""), role: "assistant", status: "completed",
          content: [{ type: "output_text", text: answer, annotations: [] }],
        }]);
      }
      return personalResponse(body, context);
    }
    if (context) {
      // Recognize the old wire format as well so the regression reports the missing context directly.
      const requestBody = typeof context.request === "string" ? context.request : context.request?.body;
      if (requestBody === "@community-support Where can I get help?") {
        assert.deepEqual(body.tools ?? [], [], "community member runs cannot use the agent’s configured MCP tools");
      }
      const contextCase = Object.entries(contextFixtures).find(([, value]) => value === requestBody)?.[0];
      if (contextCase) await writeFile(join(steeringDirectory, `context-${contextCase}.json`),
        JSON.stringify({ instructions: body.instructions, tools: body.tools, context }));
    }
    const transcript = JSON.stringify(body.input);
    if (context?.request?.body === "@sales fixture retry") {
      const trigger = JSON.stringify([context.threadUrl, context.request.createdAt, context.request.body]);
      if (!failedRetries.has(trigger)) {
        failedRetries.add(trigger);
        return Response.json({ error: { message: "Fixture service is temporarily unavailable." } }, { status: 503 });
      }
    }
    if (transcript.includes("fixture hold")) await wait(25_000, undefined, { signal: request.signal });

    const toolResults = Array.isArray(body.input) ? body.input.filter(({ type }) => type === "function_call_output") : [];
    const toolResult = toolResults.at(-1);
    const steering = steeringCase(body.input);
    if (steering?.kind === "running" && !steering.updated) await holdSteeringRequest("running", request);
    if (steering?.kind === "tool") {
      const prefix = { instructions: body.instructions, tools: body.tools, initialInput };
      if (!toolResult) {
        assert.equal(steering.updated, false, "steering should preserve the original model/tool step");
        steeringToolPrefix = prefix;
        await holdSteeringRequest("tool", request);
      } else {
        assert.deepEqual(prefix, steeringToolPrefix, "tool use and steering preserve the initial run input and reusable prompt");
      }
    }
    const probe = body.tools?.some(({ name }) => name === "connection_check");
    const connector = transcript.includes("fixture connector lookup");
    const oauthLookup = transcript.includes("fixture OAuth lookup");
    const web = transcript.includes("fixture public source");
    const connectorAliases = oauthLookup ? ["connector_1"] : ["connector_1", "connector_2_1"];
    const connectorSteps = connector || oauthLookup ? connectorAliases.length : steering?.kind === "tool" ? 1 : 0;
    if (transcript.includes("fixture two agents")) {
      const availableTools = body.instructions.includes("Help with sales questions.") ? connectorAliases : [];
      assert.deepEqual((body.tools ?? []).map(({ name }) => name).sort(), availableTools,
        "each agent receives only its own tools");
    }
    if (web) assert.equal(baseUrl, opperBaseUrl, "the web fixture runs through the Opper model endpoint");
    const expectedTool = probe ? { name: "connection_check", arguments: { value: "eldstad" } } :
      toolResults.length < connectorSteps
        ? { name: connectorAliases[toolResults.length], arguments: { customer: "Contoso" } } :
      web && toolResults.length === 0 ? { name: "search_public_web", arguments: { query: "Contoso official company profile" } } :
      web && toolResults.length === 1 ? { name: "read_public_page", arguments: { url: publicPage } } : undefined;
    let answer = sampleAnswer;
    if (steering) {
      if (steering.kind === "queued") assert.ok(steering.updated, "a queued run should include steering in its first model request");
      if (steering.kind === "tool" && toolResult) {
        assert.match(JSON.stringify(toolResult.output), /Contoso's renewal is in March/);
        assert.ok(steering.updated, "the next model step should receive both the tool result and steering");
      }
      answer = steering.updated ? steering.answer : "Stale answer before steering.";
    }
    if (toolResult) {
      if (probe) answer = "eldstad-connected";
      if (oauthLookup) {
        const outcome = JSON.stringify(toolResult.output);
        if (outcome.includes(oauthRefreshedAnswer)) answer = oauthRefreshedAnswer;
        else {
          assert.ok(outcome.includes(oauthAnswer));
          answer = oauthAnswer;
        }
      }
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
    if (expectedTool && (!toolResult || !probe)) {
      const availableTools = web ? ["read_public_page", "search_public_web"] :
        connectorSteps ? connectorAliases : [expectedTool.name];
      assert.deepEqual(body.tools.map(({ name }) => name).sort(), availableTools);
      if (web && toolResult) assert.match(JSON.stringify(toolResult.output), /About Contoso/);
      if (connectorSteps) pendingConnectorCalls.add(oauthLookup ? oauthServer : toolResults.length === 0 ? connectorUrl : secondConnectorUrl);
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
