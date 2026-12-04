import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get as getHttp } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  alternateConnectorUrl, connectorAnswer, connectorUrl, openaiBaseUrl, opperBaseUrl, publicPageAnswer,
  contextFixtures, listeningFixtures, memberJoinFixtures, personalAgentModel, personalConnectorQuestion, personalDisconnectQuestion, personalDraft,
  personalOAuthQuestion, privateBeacon, publicBeacon, sampleAnswer, secondConnectorAnswer,
  scheduledChannelFixture, scheduledPreviewPages, secondConnectorUrl, steeringFixtures, waitForSteeringSignal, workflowWritePrompt, writeAnswer, writeArguments, writeQuestion,
  draftConnectorUrl, editDraftQuestion, fixtureDraftSent, fixtureMessage,
  writingDraftQuestion, writingDraftRevise, writingDraftConflict, writingDraftIndependent,
  personalHistoryQuestion, personalHistoryRevoked, personalStopQuestion, personalRetryQuestion,
  askAgentContextQuestion, askAgentDraftQuestion, askAgentReviseQuestion, askAgentSelectedText, askAgentAnswer,
} from "./built-in-agent-provider-fixture.mjs";
import {
  oauthAnswer, oauthAuthorizationPath, oauthCallbackPath, oauthIssuer, oauthRefreshedAnswer, oauthScope, oauthServer, personalOAuthCallbackPath,
} from "./built-in-agent-oauth-fixture.mjs";

const databaseSetting = process.env.ELDSTAD_BUILT_IN_AGENT_TEST_DATABASE_URL;
const requireServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
const { Pool } = requireServer("pg");
const server = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const fixture = fileURLToPath(new URL("./built-in-agent-provider-fixture.mjs", import.meta.url));
const secret = () => randomBytes(32).toString("base64url");
const settingsPath = "/api/workspace/built-in-agent";
const connectorToolsPath = `${settingsPath}/connector/tools`;
const connectorOAuthPath = `${settingsPath}/connector/oauth`;
const personalConnectorsPath = "/api/personal-agent/connectors";
const providersPath = "/api/workspace/ai-providers";
const personalModelPath = `${providersPath}/personal-agent`;
const channelsPath = "/api/chat/channels";
const scheduleRunsPath = (agentId, channelId) => `${settingsPath}/${agentId}/channels/${channelId}/schedule-runs`;
const avatarImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=", "base64");

async function startApp(t, database, { setupToken, authSecret, openaiKey, opperKey, connectorToken, secondConnectorToken }) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-built-in-agent-test-"));
  const steeringDirectory = join(uploads, "steering-fixture");
  await mkdir(steeringDirectory);
  const app = spawn(process.execPath, ["--import", fixture, server], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: authSecret,
      ELDSTAD_DEMO: "false", ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads,
      OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: openaiKey,
      OPPER_BASE_URL: opperBaseUrl, ...(opperKey && { OPPER_API_KEY: opperKey }),
      ELDSTAD_PERSONAL_AGENT_PROVIDER: "openai", ELDSTAD_PERSONAL_AGENT_MODEL: personalAgentModel,
      ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN: connectorToken,
      ELDSTAD_AGENT_FIXTURE_SECOND_CONNECTOR_TOKEN: secondConnectorToken,
      ELDSTAD_AGENT_FIXTURE_STEERING_DIR: steeringDirectory,
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  app.stdout.on("data", (chunk) => { logs = (logs + chunk).slice(-10_000); });
  app.stderr.on("data", (chunk) => { logs = (logs + chunk).slice(-10_000); });
  app.on("error", (error) => { logs += error.message; });
  async function close(signal = "SIGTERM") {
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill(signal);
      const timer = setTimeout(() => app.kill("SIGKILL"), 4_000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await rm(uploads, { recursive: true, force: true });
  }
  t.after(() => close());
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (app.exitCode !== null || app.signalCode !== null || !app.pid) break;
    const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    await health?.body.cancel();
    if (health?.ok) return {
      origin, logs: () => logs, close,
      readAgentContext: async (kind) => JSON.parse(await readFile(join(steeringDirectory, `context-${kind}.json`), "utf8")),
      waitForSteeringRequest: (kind) => waitForSteeringSignal(steeringDirectory, `${kind}-arrived`),
      releaseSteeringRequest: (kind) => writeFile(join(steeringDirectory, `${kind}-released`), ""),
      observedWrites: () => readFile(join(steeringDirectory, "approved-write"), "utf8")
        .then((body) => body.trimEnd().split("\n").map((line) => JSON.parse(line)))
        .catch((error) => { if (error.code === "ENOENT") return []; throw error; }),
      observedEmail: () => readFile(join(steeringDirectory, "approved-email"), "utf8")
        .then((body) => body.trimEnd().split("\n").map((line) => JSON.parse(line)))
        .catch((error) => { if (error.code === "ENOENT") return []; throw error; }),
    };
    await wait(100);
  }
  assert.fail(`Disposable Eldstad server failed to start.\n${logs}`);
}

test("channel agents can run independently with separate MCP credentials", {
  skip: !databaseSetting && "Set ELDSTAD_BUILT_IN_AGENT_TEST_DATABASE_URL to a fresh disposable loopback PostgreSQL database.",
  timeout: 150_000,
}, async (t) => {
  const database = new URL(databaseSetting);
  const scheduledRunBudget = { maxTurns: 50, timeoutMs: 55_000 };
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) && database.port);
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const existing = await pool.query("select tablename from pg_catalog.pg_tables where schemaname = current_schema() limit 1");
  assert.equal(existing.rowCount, 0, "The test migrates its own empty disposable database.");

  const password = secret();
  const setupToken = secret();
  const authSecret = secret();
  const openaiKey = secret();
  const opperKey = secret();
  const connectorToken = secret();
  const secondConnectorToken = secret();
  const launch = (opperKey) => startApp(t, database, { setupToken, authSecret, openaiKey, opperKey, connectorToken, secondConnectorToken });
  let app = await launch(opperKey);
  const logs = () => app.logs();

  async function request(path, { method = "GET", cookie, body } = {}, expected = 200) {
    const { origin } = app;
    const target = new URL(path, origin);
    assert.equal(target.origin, origin);
    const raw = Buffer.isBuffer(body);
    const response = await fetch(target, {
      method, redirect: "error", signal: AbortSignal.timeout(8_000),
      headers: {
        Origin: origin, ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": raw ? "application/octet-stream" : "application/json" }),
      },
      body: raw || body === undefined ? body : JSON.stringify(body),
    });
    const statuses = Array.isArray(expected) ? expected : [expected];
    if (!statuses.includes(response.status)) {
      assert.fail(`${method} ${path} returned ${response.status}, wanted ${statuses.join(" or ")}.\n${await response.text()}\n${logs()}`);
    }
    return response;
  }
  const json = async (path, options, status) => (await request(path, options, status)).json();
  const write = async (path, options, status) => (await request(path, options, status)).body?.cancel();
  const post = (body, cookie) => ({ method: "POST", body, cookie });
  const put = (body, cookie) => ({ method: "PUT", body, cookie });
  async function waitForScheduledRun(path, cookie, predicate) {
    let runs;
    for (let attempt = 0; attempt < 80; attempt++) {
      ({ runs } = await json(path, { cookie }));
      const run = runs.find(predicate);
      if (run) return run;
      await wait(100);
    }
    assert.fail(`No matching scheduled run at ${path}: ${JSON.stringify(runs)}.\n${logs()}`);
  }

  function assertSafeScheduledTrace(trace) {
    const { preview, ...metadata } = trace;
    if (trace.run.trigger === "schedule") assert.equal(preview, undefined, "automatic runs do not expose private preview content");
    const runKeys = new Set(["id", "trigger", "scheduledFor", "startedAt", "finishedAt", "status", "provider", "model", "turns", "maxTurns",
      "timeoutMs", "error", "messageId", "publishedAt"]);
    assert.ok(Object.keys(trace.run).every((key) => runKeys.has(key)), "run summaries only expose their allowed metadata fields");
    const eventKeys = new Set(["id", "at", "type", "turn", "tool", "durationMs", "outcome", "page"]);
    let previousId = 0;
    for (const event of trace.events) {
      assert.ok(Object.keys(event).every((key) => eventKeys.has(key)), "trace events only expose their allowed metadata fields");
      assert.ok(Number.isSafeInteger(event.id) && event.id > previousId);
      previousId = event.id;
      assert.ok(Date.parse(event.at) > 0);
      if (event.durationMs !== undefined) assert.ok(Number.isFinite(event.durationMs) && event.durationMs >= 0);
      if (event.page) {
        assert.equal(event.type, "tool_finished");
        assert.equal(event.tool, "read_public_page");
        assert.ok(Object.keys(event.page).every((key) => key === "url" || key === "reason"));
        if (event.page.url) {
          const target = new URL(event.page.url);
          assert.equal(target.protocol, "https:");
          assert.equal(target.username + target.password + target.search + target.hash, "");
          if (event.outcome === "blocked") assert.equal(event.page.url, target.origin);
        }
      }
    }
    const encoded = JSON.stringify(metadata);
    for (const source of [scheduledChannelFixture.instructions, scheduledChannelFixture.prompt, scheduledChannelFixture.topic,
      scheduledChannelFixture.exhausted.prompt, scheduledChannelFixture.exhausted.timeoutPrompt, scheduledChannelFixture.exhausted.topic,
      scheduledChannelFixture.restart.prompt,
      scheduledChannelFixture.restart.topic, scheduledChannelFixture.preview.testPrompt, scheduledChannelFixture.preview.topic,
      scheduledChannelFixture.preview.testDigest, scheduledChannelFixture.commit, scheduledChannelFixture.digest, "joch/eldstad",
      connectorToken, openaiKey, opperKey, scheduledChannelFixture.connector, scheduledPreviewPages.detail,
      "fixture-page-query", "unlisted-fixture-path"]) {
      assert.ok(!encoded.includes(source), "run traces omit credentials, prompts, channel content, and tool arguments and results");
    }
  }

  async function authorizeOAuth(callback, cookie, expected = [200], fetchMode = "navigate") {
    assert.equal(callback.origin, app.origin);
    const response = await new Promise((resolve, reject) => {
      getHttp(callback, { signal: AbortSignal.timeout(8_000), headers: {
        Cookie: cookie, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": fetchMode,
      } }, (message) => {
        const chunks = [];
        message.setEncoding("utf8");
        message.on("data", (chunk) => chunks.push(chunk));
        message.once("end", () => resolve({ status: message.statusCode, headers: message.headers, body: chunks.join("") }));
        message.once("error", reject);
      }).once("error", reject);
    });
    assert.ok(expected.includes(response.status), `OAuth callback returned ${response.status}, wanted ${expected.join(" or ")}.`);
    return response;
  }

  const signIn = async (email) => {
    const response = await request("/api/auth/sign-in/email", post({ email, password }));
    await response.body.cancel();
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  };
  async function acceptInvite(name, cookie) {
    const email = `${name.toLowerCase()}@example.test`;
    const { url } = await json("/api/workspace/invites", post({ email }, cookie), 201);
    const token = new URL(url).hash.slice(1);
    await write("/api/workspace/join", post({ email, password, name, token }), 201);
    return email;
  }
  async function invite(name, cookie) {
    const email = await acceptInvite(name, cookie);
    const member = await signIn(email);
    const { user } = await json("/api/session", { cookie: member });
    return { cookie: member, id: user.id };
  }

  await write("/api/workspace/setup", post({
    name: "Workspace owner", email: "owner@example.test", password, workspaceName: "Agent workflow", token: setupToken,
  }), 201);
  const owner = await signIn("owner@example.test");
  assert.deepEqual(await json(personalModelPath, { cookie: owner }), { provider: { kind: "openai", model: personalAgentModel } });
  const requester = await invite("Requester", owner);
  const outsider = await invite("Outsider", owner);
  const { defaultChannelId } = await json(channelsPath, { cookie: owner });
  const { channel } = await json(channelsPath, post({ name: "agent-private", visibility: "private" }, owner), 201);
  const channelPath = `${channelsPath}/${channel.id}`;
  const messagePath = `/api/chat/messages?channelId=${channel.id}`;
  const runPath = (threadId) => `${channelPath}/threads/${threadId}/agent-runs`;
  const choices = (cookie, channelId = channel.id) => json(`${channelsPath}/${channelId}/references`, { cookie });
  const getRuns = async (threadId, cookie = requester.cookie) => (await json(runPath(threadId), { cookie })).runs;
  const getThread = async (threadId) => (await json(`/api/chat?channelId=${channel.id}`, { cookie: requester.cookie })).messages
    .filter((message) => message.threadId === threadId);
  const action = (threadId, runId, name) => `${runPath(threadId)}/${runId}/${name}`;
  async function status(threadId, wanted, triggerMessageId = threadId, cookie = requester.cookie, name) {
    let last;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      last = (await getRuns(threadId, cookie)).find((run) =>
        run.triggerMessageId === triggerMessageId && (name === undefined || run.name === name));
      if (last?.status === wanted) return last;
      if (["succeeded", "failed", "cancelled"].includes(last?.status)) break;
      await wait(100);
    }
    assert.fail(`Expected the run to be ${wanted}, received ${JSON.stringify(last)}.\n${logs()}`);
  }

  await write(`${channelPath}/members/${requester.id}`, { method: "PUT", cookie: owner }, 204);
  await t.test("personal agent search and channel drafts keep the requester and audience boundaries", async () => {
    const path = "/api/personal-agent";
    const getAgent = (cookie) => json(path, { cookie });
    const question = "What are the beacons?";
    const ask = (cookie, body) => json(`${path}/runs`, post(body, cookie), 202);
    const channelMessages = `/api/chat/messages?channelId=${defaultChannelId}`;
    const sendPlain = (path, body, threadId = null) => json(path, post({ idempotencyKey: randomUUID(), threadId, body }, owner));
    const { message: visibleMessage } = await sendPlain(channelMessages, publicBeacon);
    const { message: restrictedMessage } = await sendPlain(messagePath, privateBeacon);

    await write(path, {}, 401);
    assert.deepEqual(await getAgent(owner), { available: true, agent: null, runs: [] });
    await write(`${path}/runs`, post({ idempotencyKey: randomUUID(), question }, owner), 409);
    assert.deepEqual(await json(path, put({ name: "" }, owner)), { agent: { name: "Agent" } });
    assert.deepEqual(await json(path, put({ name: "Ember" }, outsider.cookie)), { agent: { name: "Ember" } });
    await write(`${path}/runs`, post({ idempotencyKey: randomUUID(), question,
      origin: { kind: "local", channelId: channel.id } }, outsider.cookie), 404);

    async function finish(cookie, id) {
      for (let check = 0; check < 100; check += 1) {
        const { runs } = await getAgent(cookie);
        const run = runs.find((entry) => entry.id === id);
        if (run?.status === "succeeded") return run;
        assert.notEqual(run?.status, "failed", `${JSON.stringify(run)}\n${logs()}`);
        await wait(80);
      }
      assert.fail(`Personal run did not finish.\n${logs()}`);
    }

    const ownerAsk = { question, idempotencyKey: randomUUID() };
    const { run: ownerRun } = await ask(owner, ownerAsk);
    assert.equal((await ask(owner, ownerAsk)).run.id, ownerRun.id);
    const { run: outsiderRun } = await ask(outsider.cookie, { question, idempotencyKey: randomUUID() });
    const ownerAnswer = await finish(owner, ownerRun.id);
    const outsiderAnswer = await finish(outsider.cookie, outsiderRun.id);
    assert.match(ownerAnswer.answer, /Cedar and Pine/);
    assert.match(outsiderAnswer.answer, /Pine/);
    assert.doesNotMatch(outsiderAnswer.answer, /Cedar/);
    assert.deepEqual(new Set(ownerAnswer.sources.map(({ href }) => new URL(href).pathname)),
      new Set([`/messages/${visibleMessage.id}`, `/messages/${restrictedMessage.id}`]));
    assert.deepEqual(outsiderAnswer.sources.map(({ href }) => new URL(href).pathname), [`/messages/${visibleMessage.id}`]);
    const followUp = await ask(owner, { question: personalHistoryQuestion, idempotencyKey: randomUUID() });
    const fromHistory = await finish(owner, followUp.run.id);
    assert.equal(fromHistory.writingDraft.text, "We found Cedar and Pine.");
    assert.deepEqual(fromHistory.sources.map(({ href }) => new URL(href).pathname), ownerAnswer.sources.map(({ href }) => new URL(href).pathname));

    const personalConnector = { url: connectorUrl, auth: "bearer", token: connectorToken, tools: ["customer_lookup"] };
    await write(personalConnectorsPath, {}, 401);
    await write(personalConnectorsPath, put({ connectors: [{ ...personalConnector, tools: ["customer_update"] }] }, owner), 422);
    const { tools } = await json(`${personalConnectorsPath}/tools`, post({ url: connectorUrl, auth: "bearer", token: connectorToken }, owner));
    assert.equal(tools.find(({ name }) => name === "customer_lookup")?.readOnly, true);
    assert.equal(tools.find(({ name }) => name === "customer_update")?.readOnly, false);
    const expected = { connectors: [{ url: connectorUrl, tools: ["customer_lookup"], hasToken: true }] };
    assert.deepEqual(await json(personalConnectorsPath, put({ connectors: [personalConnector] }, owner)), expected);
    assert.deepEqual(await json(personalConnectorsPath, { cookie: outsider.cookie }), { connectors: [] });
    assert.deepEqual(await json(personalConnectorsPath, { cookie: owner }), expected);
    const { run: connected } = await ask(owner, { question: personalConnectorQuestion, idempotencyKey: randomUUID() });
    assert.equal((await finish(owner, connected.id)).answer, connectorAnswer);
    const { run: disconnecting } = await ask(owner, { question: personalDisconnectQuestion, idempotencyKey: randomUUID() });
    await app.waitForSteeringRequest("personal-mcp-disconnect");
    await json(personalConnectorsPath, put({ connectors: [] }, owner));
    await app.releaseSteeringRequest("personal-mcp-disconnect");
    const personalRunPath = `${path}/runs/${disconnecting.id}`;
    let disconnected;
    for (let check = 0; check < 100; check += 1) {
      ({ run: disconnected } = await json(personalRunPath, { cookie: owner }));
      if (disconnected.status !== "running") break;
      await wait(80);
    }
    assert.equal(disconnected?.status, "failed", "disconnecting prevents delivery of an in-flight answer");
    assert.equal(disconnected.answer, undefined);
    assert.deepEqual(await json(personalConnectorsPath, put({ connectors: [personalConnector] }, owner)), expected);

    await sendPlain(channelMessages, "This reply was visible when the draft started.", visibleMessage.id);
    const { run: draftRun } = await ask(owner, { question: "Suggest a reply privately", idempotencyKey: randomUUID(),
      origin: { kind: "local", channelId: defaultChannelId, threadId: visibleMessage.id } });
    await app.waitForSteeringRequest("personal-draft");
    for (let reply = 1; reply <= 16; reply += 1) await sendPlain(channelMessages, `New thread reply ${reply}`, visibleMessage.id);
    await app.releaseSteeringRequest("personal-draft");
    const draft = await finish(owner, draftRun.id);
    assert.equal(draft.answer, personalDraft);
    assert.equal(draft.origin.threadId, visibleMessage.id);
    assert.match(draft.origin.label, /^#/);
    assert.deepEqual((await getAgent(outsider.cookie)).runs.map(({ id }) => id), [outsiderRun.id]);
    const { messages } = await json(`/api/chat?channelId=${defaultChannelId}`, { cookie: outsider.cookie });
    assert.equal(messages.some(({ body }) => body === personalDraft || body === draftRun.question), false);

    await json(path, put({ name: "Agent" }, requester.cookie));
    const { run: revokedRun } = await ask(requester.cookie, { question: "Check beacon access during this run", idempotencyKey: randomUUID() });
    await app.waitForSteeringRequest("personal-revoke");
    try {
      await write(`${channelPath}/members/${requester.id}`, { method: "DELETE", cookie: owner }, 204);
      await app.releaseSteeringRequest("personal-revoke");
      for (let check = 0; check < 100; check += 1) {
        const run = (await getAgent(requester.cookie)).runs.find(({ id }) => id === revokedRun.id);
        assert.notEqual(run.status, "succeeded", "a run can’t deliver content from a source the requester just lost");
        if (run.status === "failed") {
          assert.equal(run.answer, undefined);
          assert.equal(run.sources, undefined);
          return;
        }
        await wait(80);
      }
      assert.fail(`A personal run with revoked source access did not fail.\n${logs()}`);
    } finally {
      await write(`${channelPath}/members/${requester.id}`, { method: "PUT", cookie: owner }, 204);
    }
  });
  await t.test("personal follow-ups exclude inaccessible sources, and runs can stop and retry", async () => {
    const path = "/api/personal-agent/runs";
    const ask = async (question, cookie = requester.cookie) => (await json(path, post({ question, idempotencyKey: randomUUID() }, cookie), 202)).run;
    async function waitFor(id, wanted, cookie = requester.cookie) {
      let run;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        ({ run } = await json(`${path}/${id}`, { cookie }));
        if (run.status === wanted) return run;
        if (["succeeded", "failed", "cancelled"].includes(run.status)) break;
        await wait(80);
      }
      assert.fail(`Expected personal run ${wanted}, received ${JSON.stringify(run)}.\n${logs()}`);
    }
    const seeded = await ask("Look up the beacons for my test");
    assert.match((await waitFor(seeded.id, "succeeded")).answer, /Cedar and Pine/);
    await write(`${channelPath}/members/${requester.id}`, { method: "DELETE", cookie: owner }, 204);
    try {
      const followUp = await ask(personalHistoryRevoked);
      assert.doesNotMatch((await waitFor(followUp.id, "succeeded")).answer, /Cedar/);
    } finally {
      await write(`${channelPath}/members/${requester.id}`, { method: "PUT", cookie: owner }, 204);
    }

    const running = await ask(personalStopQuestion);
    await app.waitForSteeringRequest("personal-stop");
    const cancel = `${path}/${running.id}/cancel`;
    await write(cancel, post({}, outsider.cookie), 404);
    assert.equal((await json(cancel, post({}, requester.cookie))).run.status, "cancelled");
    await write(`${path}/${running.id}/retry`, post({}, requester.cookie), 409);

    const transient = await ask(personalRetryQuestion);
    const failed = await waitFor(transient.id, "failed");
    assert.equal(failed.retryable, true);
    const retry = `${path}/${transient.id}/retry`;
    await write(retry, post({}, outsider.cookie), 404);
    const { run: queued } = await json(retry, post({}, requester.cookie));
    assert.equal(queued.id, transient.id);
    assert.equal(queued.status, "queued");
    assert.match((await waitFor(transient.id, "succeeded")).answer, /Cedar and Pine/);
    assert.equal((await waitFor(running.id, "cancelled")).answer, undefined);
  });

  await t.test("a private writing draft can be edited, revised in chat, and saved as a thread draft", async () => {
    const channelMessages = `/api/chat/messages?channelId=${defaultChannelId}`;
    const { message: root } = await json(channelMessages, post({ idempotencyKey: randomUUID(), threadId: null,
      body: "What should people try in the pilot this week?" }, owner));
    const path = "/api/personal-agent";
    const ask = async (question, draftId) => (await json(`${path}/runs`, post({ question,
      idempotencyKey: randomUUID(), ...(draftId && { draftId }) }, owner), 202)).run;
    const read = async (id) => (await json(`${path}/runs/${id}`, { cookie: owner })).run;
    async function finish(id) {
      for (let check = 0; check < 100; check += 1) {
        const run = await read(id);
        if (run.status === "succeeded") return run;
        assert.notEqual(run.status, "failed", `${JSON.stringify(run)}\n${logs()}`);
        await wait(80);
      }
      assert.fail(`Writing draft run did not finish.\n${logs()}`);
    }
    const created = await ask(`${writingDraftQuestion} ${app.origin}/threads/${root.id}`);
    const { writingDraft: first } = await finish(created.id);
    assert.deepEqual(first, { id: created.id, revision: 1, title: "Pilot update", text: "Here is the pilot update.",
      thread: { channelId: defaultChannelId, threadId: root.id } });
    const editPath = `${path}/writing-drafts/${created.id}`;
    const edit = async (revision, text) => (await json(editPath, put({ revision, text }, owner))).draft;
    await write(editPath, put({ revision: first.revision, text: "Unauthorized edit" }, outsider.cookie), 404);
    const edited = await edit(first.revision, "I edited the draft myself.");
    const revised = await finish((await ask(writingDraftRevise, first.id)).id);
    assert.equal(revised.answer, "I revised the draft.");
    assert.equal(revised.writingDraft, undefined);
    const afterRevision = (await read(first.id)).writingDraft;
    assert.equal(afterRevision.text, `Revised: ${edited.text}`);

    const pending = await ask(writingDraftConflict, first.id);
    await app.waitForSteeringRequest("writing-draft-conflict");
    const finalEdit = await edit(afterRevision.revision, "The final text I chose to keep.");
    await app.releaseSteeringRequest("writing-draft-conflict");
    assert.match((await finish(pending.id)).answer, /latest edits are still there/);
    assert.deepEqual((await read(first.id)).writingDraft, finalEdit);

    const separate = await finish((await ask(writingDraftIndependent, first.id)).id);
    assert.equal(separate.writingDraft.text, "A separate note.");
    assert.equal(separate.writingDraft.thread, undefined);
    assert.deepEqual((await read(first.id)).writingDraft, finalEdit);

    const threadPath = `${editPath}/thread-draft`;
    const scope = `local:${defaultChannelId}:${root.id}`;
    const draftsPath = "/api/chat/drafts";
    await write(threadPath, post({ revision: finalEdit.revision }, outsider.cookie), 404);
    await write(threadPath, post({ revision: afterRevision.revision }, owner), 409);
    const { draft: existing } = await json(draftsPath, put({ scope, expectedRevision: 0, content: { text: "Existing reply" } }, owner));
    await write(threadPath, post({ revision: finalEdit.revision }, owner), 409);
    assert.deepEqual((await json(draftsPath, { cookie: owner })).drafts.find((draft) => draft.scope === scope), existing);
    await json(draftsPath, put({ scope, expectedRevision: existing.revision, content: null }, owner));
    const saved = await json(threadPath, post({ revision: finalEdit.revision }, owner));
    assert.deepEqual(saved.thread, first.thread);
    assert.deepEqual(saved.draft.content, { text: finalEdit.text });
    assert.deepEqual(await json(threadPath, post({ revision: finalEdit.revision }, owner)), saved);
    const { messages } = await json(`/api/chat?channelId=${defaultChannelId}`, { cookie: owner });
    assert.ok(!messages.some(({ threadId }) => threadId === root.id), "saving a draft does not post the reply");
  });

  await t.test("Ask Agent keeps an explicitly selected reply and lets the user follow up and draft in the same chat", async () => {
    const path = "/api/personal-agent/runs";
    const { channel: attachedChannel } = await json(channelsPath, post({ name: "agent-attached", visibility: "private" }, owner), 201);
    const attachedMessages = `/api/chat/messages?channelId=${attachedChannel.id}`;
    const sendPlain = async (body, threadId = null) => (await json(attachedMessages, post({ idempotencyKey: randomUUID(), threadId, body }, owner))).message;
    const root = await sendPlain("Attached thread root");
    const selected = await sendPlain(askAgentSelectedText, root.id);
    for (let index = 0; index < 17; index += 1) await sendPlain(`Recent attached reply ${index}`, root.id);
    const anotherRoot = await sendPlain("Another thread root");
    const thread = { channelId: attachedChannel.id, threadId: root.id };
    const origin = { kind: "local", ...thread, surface: "chat", messageId: selected.id };
    const question = { question: askAgentContextQuestion, idempotencyKey: randomUUID(), origin };
    await write(path, post(question, outsider.cookie), 404);
    await write(path, post({ ...question, origin: { ...origin, messageId: anotherRoot.id } }, owner), 404);
    const read = async (id) => (await json(`${path}/${id}`, { cookie: owner })).run;
    async function finish(id) {
      for (let check = 0; check < 100; check += 1) {
        const run = await read(id);
        if (run.status === "succeeded") return run;
        assert.notEqual(run.status, "failed", `${JSON.stringify(run)}\n${logs()}`);
        await wait(80);
      }
      assert.fail(`Attached Agent run did not finish.\n${logs()}`);
    }
    const { run: queued } = await json(path, post(question, owner), 202);
    assert.equal((await json(path, post(question, owner), 202)).run.id, queued.id);
    await write(path, post({ ...question, origin: { ...origin, messageId: root.id } }, owner), 409);
    const answered = await finish(queued.id);
    assert.equal(answered.answer, askAgentAnswer);
    assert.equal(answered.origin.messageId, selected.id);

    const headerOrigin = { kind: "local", ...thread, surface: "chat" };
    const { run: drafting } = await json(path, post({ idempotencyKey: randomUUID(), question: askAgentDraftQuestion, origin: headerOrigin }, owner), 202);
    const { writingDraft } = await finish(drafting.id);
    assert.deepEqual(writingDraft.thread, thread);
    assert.equal(writingDraft.text, "Thanks for confirming Alder.");
    const revise = { idempotencyKey: randomUUID(), question: askAgentReviseQuestion, origin, draftId: writingDraft.id };
    await write(path, post({ ...revise, origin: { ...headerOrigin, threadId: anotherRoot.id } }, owner), [404, 409]);
    const { run: revising } = await json(path, post(revise, owner), 202);
    await finish(revising.id);
    const revised = (await read(drafting.id)).writingDraft;
    assert.equal(revised.text, `Revised: ${writingDraft.text}`);
    const saved = await json(`/api/personal-agent/writing-drafts/${drafting.id}/thread-draft`, post({ revision: revised.revision }, owner));
    assert.deepEqual(saved.thread, thread);
    assert.equal(saved.draft.content.text, revised.text);
    const { messages } = await json(`/api/chat?channelId=${attachedChannel.id}`, { cookie: owner });
    assert.ok(!messages.some(({ body }) => body === revised.text), "the reply is still a draft");
  });

  await t.test("personal MCP OAuth binds consent and credentials to the personal agent", async () => {
    const start = `${personalConnectorsPath}/oauth/start`;
    const { flowId, authorizationUrl } = await json(start, post({ url: oauthServer }, requester.cookie));
    const authorize = new URL(authorizationUrl);
    assert.equal(authorize.origin, oauthIssuer);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    const callback = new URL(authorize.searchParams.get("redirect_uri"));
    assert.equal(callback.pathname, personalOAuthCallbackPath);
    assert.equal(callback.origin, app.origin);
    callback.searchParams.set("code", `fixture-code-${authorize.searchParams.get("code_challenge")}`);
    callback.searchParams.set("state", authorize.searchParams.get("state"));
    callback.searchParams.set("iss", oauthIssuer);
    const poll = `${personalConnectorsPath}/oauth/${flowId}`;
    assert.equal((await json(poll, { cookie: requester.cookie })).status, "pending");
    await write(poll, { cookie: owner }, [403, 404]);
    await authorizeOAuth(callback, owner, [400, 403, 404]);
    await authorizeOAuth(callback, requester.cookie, [403], "cors");
    const response = await authorizeOAuth(callback, requester.cookie);
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    assert.ok(!response.body.includes(callback.searchParams.get("code")));
    assert.equal((await json(poll, { cookie: requester.cookie })).status, "connected");
    await authorizeOAuth(callback, requester.cookie, [400, 404, 409, 410]);
    const connection = { url: oauthServer, auth: "oauth", oauthFlowId: flowId, tools: ["customer_lookup"] };
    await write(personalConnectorsPath, put({ connectors: [connection] }, owner), [403, 404, 409, 422]);
    assert.deepEqual(await json(personalConnectorsPath, put({ connectors: [connection] }, requester.cookie)), {
      connectors: [{ url: oauthServer, tools: ["customer_lookup"], hasToken: false, oauthStatus: "connected" }],
    });
    await write(personalConnectorsPath, put({ connectors: [connection] }, requester.cookie), [404, 409, 422]);
    const { run: queued } = await json("/api/personal-agent/runs", post({
      question: personalOAuthQuestion, idempotencyKey: randomUUID(),
    }, requester.cookie), 202);
    let answer;
    for (let check = 0; check < 100; check += 1) {
      ({ run: answer } = await json(`/api/personal-agent/runs/${queued.id}`, { cookie: requester.cookie }));
      if (["succeeded", "failed"].includes(answer.status)) break;
      await wait(80);
    }
    assert.equal(answer?.status, "succeeded", JSON.stringify(answer));
    assert.equal(answer.answer, oauthRefreshedAnswer);
    await json(personalConnectorsPath, put({ connectors: [] }, requester.cookie));
  });
  await t.test("scheduled personal tasks persist, run privately, and respect current channel access", async () => {
    const tasksPath = "/api/personal-agent/tasks";
    const activityPath = "/api/chat/activity";
    const input = { name: "Beacon digest", instructions: "Check scheduled beacons", recurrence: "daily",
      time: "09:00", timeZone: "Europe/Stockholm", channelId: channel.id, notify: true };
    const draft = { task: input, idempotencyKey: randomUUID() };
    const tasks = async (cookie) => (await json(tasksPath, { cookie })).tasks;
    const activity = async (cookie) => (await json(activityPath, { cookie })).scheduledTasks;
    const pause = async (id, paused) => (await json(`${tasksPath}/${id}/pause`, post({ paused }, owner))).task;
    const forceDue = (id) => pool.query("update personal_agent_tasks set next_run_at = clock_timestamp() - interval '2 days' where id = $1", [id]);
    async function waitForScheduledRun(cookie, id, status) {
      for (let attempt = 0; attempt < 130; attempt += 1) {
        const task = (await tasks(cookie)).find((task) => task.id === id);
        if (task?.lastRun?.status === status) return task.lastRun.id;
        if (task?.lastRun?.status === "failed") assert.fail(`Unexpected scheduled task failure.\n${logs()}`);
        await wait(100);
      }
      assert.fail(`Scheduled task did not become ${status}.\n${logs()}`);
    }

    await write(tasksPath, {}, 401);
    await write(tasksPath, post(draft, outsider.cookie), 404);
    const { task } = await json(tasksPath, post(draft, owner), 201);
    assert.deepEqual((await json(tasksPath, post(draft, owner), 201)).task, task);
    assert.deepEqual(await tasks(outsider.cookie), []);
    await write(`${tasksPath}/${task.id}`, put(input, outsider.cookie), 404);
    assert.equal((await pause(task.id, true)).nextRunAt, null);
    assert.equal((await pause(task.id, true)).paused, true);
    assert.ok(Date.parse((await pause(task.id, false)).nextRunAt) > Date.now());

    await app.close();
    await forceDue(task.id);
    app = await launch(opperKey);
    const runId = await waitForScheduledRun(owner, task.id, "succeeded");
    const runPath = `/api/personal-agent/runs/${runId}`;
    const { run } = await json(runPath, { cookie: owner });
    assert.equal(run.scheduled.taskId, task.id);
    assert.match(run.answer, /Cedar is the private beacon/);
    assert.equal(run.sources.length, 1);
    assert.match(run.sources[0].label, /#agent-private/);
    assert.ok(Date.parse((await tasks(owner))[0].nextRunAt) > Date.now());
    assert.equal((await pool.query("select count(*)::int as count from personal_agent_runs where task_id = $1", [task.id])).rows[0].count, 1);
    await write(runPath, { cookie: outsider.cookie }, 404);
    assert.deepEqual(await activity(outsider.cookie), []);
    const scheduledActivity = (await activity(owner)).find((entry) => entry.runId === runId);
    assert.equal(scheduledActivity?.unread, true);
    assert.match(scheduledActivity.preview, /Cedar is the private beacon/);
    const beforeRead = await json(`${activityPath}/summary`, { cookie: owner });
    assert.deepEqual(beforeRead.unreadScheduledRunIds, [runId]);
    assert.deepEqual((await json(`${activityPath}/summary`, { cookie: outsider.cookie })).unreadScheduledRunIds, []);
    await write(`${activityPath}/scheduled-tasks/${runId}/read`, { method: "POST", cookie: owner }, 204);
    assert.equal((await activity(owner)).find((entry) => entry.runId === runId)?.unread, false);
    const afterRead = await json(`${activityPath}/summary`, { cookie: owner });
    assert.deepEqual(afterRead.unreadScheduledRunIds, []);
    assert.equal(afterRead.unreadCount, beforeRead.unreadCount - 1);
    const { messages } = await json(`/api/chat?channelId=${channel.id}`, { cookie: owner });
    assert.ok(messages.every(({ body }) => !body.includes("Cedar is the private beacon")));

    const runNowPath = `${tasksPath}/${task.id}/runs`;
    const manualInput = { idempotencyKey: randomUUID() };
    await write(runNowPath, post(manualInput, undefined), 401);
    await write(runNowPath, post(manualInput, outsider.cookie), 404);
    const nextRunAt = (await tasks(owner))[0].nextRunAt;
    const { run: manual } = await json(runNowPath, post(manualInput, owner), 202);
    const retry = await json(runNowPath, post(manualInput, owner), 202);
    assert.equal(retry.run.id, manual.id, "retrying a workflow start returns the original run");
    assert.equal(retry.task.nextRunAt, nextRunAt, "a manual run leaves the schedule in place");
    assert.equal(manual.scheduled.taskId, task.id);
    assert.equal(manual.scheduled.trigger, "manual");
    assert.equal(await waitForScheduledRun(owner, task.id, "succeeded"), manual.id);
    const manualRunPath = `/api/personal-agent/runs/${manual.id}`;
    assert.match((await json(manualRunPath, { cookie: owner })).run.answer, /Cedar is the private beacon/);
    await write(manualRunPath, { cookie: outsider.cookie }, 404);
    assert.equal((await pool.query("select count(*)::int as count from personal_agent_runs where task_id = $1", [task.id])).rows[0].count, 2);

    const { task: onDemand } = await json(tasksPath, post({
      task: { ...input, name: "Beacon on demand", recurrence: "manual" }, idempotencyKey: randomUUID(),
    }, owner), 201);
    assert.equal(onDemand.nextRunAt, null);
    await write(`${tasksPath}/${onDemand.id}/pause`, post({ paused: true }, owner), 409);
    const { run: onDemandRun } = await json(`${tasksPath}/${onDemand.id}/runs`, post({ idempotencyKey: randomUUID() }, owner), 202);
    assert.equal(await waitForScheduledRun(owner, onDemand.id, "succeeded"), onDemandRun.id);
    assert.equal((await tasks(owner)).find(({ id }) => id === onDemand.id).nextRunAt, null);
    await write(`${tasksPath}/${onDemand.id}`, { method: "DELETE", cookie: owner }, 204);

    const { task: restricted } = await json(tasksPath, post({ ...draft, idempotencyKey: randomUUID() }, requester.cookie), 201);
    await write(`${channelPath}/members/${requester.id}`, { method: "DELETE", cookie: owner }, 204);
    try {
      await forceDue(restricted.id);
      const restrictedRunId = await waitForScheduledRun(requester.cookie, restricted.id, "failed");
      const { run: failed } = await json(`/api/personal-agent/runs/${restrictedRunId}`, { cookie: requester.cookie });
      assert.equal(failed.answer, undefined);
      assert.equal(failed.sources, undefined);
      assert.deepEqual(await activity(requester.cookie), []);
    } finally {
      await write(`${channelPath}/members/${requester.id}`, { method: "PUT", cookie: owner }, 204);
    }
    await write(`${tasksPath}/${restricted.id}`, { method: "DELETE", cookie: requester.cookie }, 204);
    await write(`${tasksPath}/${task.id}`, { method: "DELETE", cookie: owner }, 204);
    assert.deepEqual(await tasks(owner), []);
    assert.equal((await json(runPath, { cookie: owner })).run.id, runId, "removing a schedule keeps prior private results");
  });
  await t.test("automatic personal MCP writes pause for an exact approval and resume after restart", async () => {
    const { connectors } = await json(personalConnectorsPath, put({
      connectors: [{ url: connectorUrl, auth: "bearer", token: connectorToken }],
    }, owner));
    assert.deepEqual(connectors, [{ url: connectorUrl, tools: [], hasToken: true }]);
    const start = async (origin) => (await json("/api/personal-agent/runs", post({
      question: writeQuestion, idempotencyKey: randomUUID(), ...(origin && { origin }),
    }, owner), 202)).run.id;
    const path = (id) => `/api/personal-agent/runs/${id}`;
    async function statusOf(id, wanted) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const { run } = await json(path(id), { cookie: owner });
        if (run.status === wanted) return run;
        assert.notEqual(run.status, "failed", JSON.stringify(run));
        await wait(100);
      }
      assert.fail(`Personal run did not enter ${wanted}.\n${logs()}`);
    }
    const id = await start();
    const { approval } = await statusOf(id, "waiting_approval");
    assert.equal(approval.tool, "customer_update");
    assert.equal(approval.server, new URL(connectorUrl).origin);
    assert.deepEqual(approval.arguments, writeArguments);
    assert.deepEqual(await app.observedWrites(), []);
    await write(`${path(id)}/approval`, post({ approvalId: approval.id, decision: "approve" }, requester.cookie), 404);
    await app.close();
    app = await launch(opperKey);
    assert.deepEqual((await statusOf(id, "waiting_approval")).approval, approval);
    const approve = { approvalId: approval.id, decision: "approve" };
    await json(`${path(id)}/approval`, post(approve, owner));
    await write(`${path(id)}/approval`, post(approve, owner), 409);
    assert.equal((await statusOf(id, "succeeded")).answer, writeAnswer);
    assert.deepEqual(await app.observedWrites(), [writeArguments]);

    const draft = await start({ kind: "local", channelId: defaultChannelId });
    const waitingDraft = await statusOf(draft, "waiting_approval");
    await json(`${path(draft)}/approval`, post({ approvalId: waitingDraft.approval.id, decision: "decline" }, owner));
    assert.match((await statusOf(draft, "succeeded")).answer, /did not run/);
    assert.deepEqual(await app.observedWrites(), [writeArguments]);

    const { task } = await json("/api/personal-agent/tasks", post({
      idempotencyKey: randomUUID(),
      task: { name: "Review workflow fixture", instructions: writeQuestion, recurrence: "daily", time: "09:00",
        timeZone: "Europe/Stockholm", notify: false },
    }, owner), 201);
    await pool.query("update personal_agent_tasks set next_run_at = clock_timestamp() - interval '1 minute' where id = $1", [task.id]);
    let scheduledId;
    for (let attempt = 0; attempt < 90 && !scheduledId; attempt++) {
      const { tasks } = await json("/api/personal-agent/tasks", { cookie: owner });
      scheduledId = tasks.find(({ id }) => id === task.id)?.lastRun?.id;
      if (!scheduledId) await wait(100);
    }
    assert.ok(scheduledId);
    const waitingTask = await statusOf(scheduledId, "waiting_approval");
    await json(`${path(scheduledId)}/approval`, post({ approvalId: waitingTask.approval.id, decision: "approve" }, owner));
    assert.equal((await statusOf(scheduledId, "succeeded")).answer, writeAnswer);
    assert.deepEqual(await app.observedWrites(), [writeArguments, writeArguments]);
    await write(`/api/personal-agent/tasks/${task.id}`, { method: "DELETE", cookie: owner }, 204);
    await json(personalConnectorsPath, put({ connectors: [] }, owner));
  });
  await write(settingsPath, {}, 401);
  await write(settingsPath, { cookie: requester.cookie }, 403);
  const discoverConnector = { channelId: channel.id, url: connectorUrl, token: connectorToken };
  await write(connectorToolsPath, post(discoverConnector), 401);
  await write(connectorToolsPath, post(discoverConnector, requester.cookie), 403);
  await write(connectorToolsPath, post({ ...discoverConnector, url: "http://crm.eldstad.example.test/mcp" }, owner), 400);
  const connectorCatalog = await json(connectorToolsPath, post(discoverConnector, owner));
  assert.deepEqual(connectorCatalog.tools.map(({ name, readOnly }) => ({ name, readOnly })).toSorted((left, right) =>
    left.name.localeCompare(right.name)), [
    { name: "customer_delete", readOnly: false },
    { name: "customer_import", readOnly: false },
    { name: "customer_lookup", readOnly: true },
    { name: "customer_reset", readOnly: false },
    { name: "customer_update", readOnly: false },
  ]);
  assert.deepEqual(connectorCatalog.tools.find(({ name }) => name === "customer_lookup"), {
    name: "customer_lookup", title: "Look up a customer", description: "Read a customer record.", readOnly: true,
  });
  assert.ok(!JSON.stringify(connectorCatalog).includes(connectorToken), "discovery never exposes credentials");
  assert.deepEqual((await json(settingsPath, { cookie: owner })).agents, []);
  await write(providersPath, {}, 401);
  await write(providersPath, { cookie: requester.cookie }, 403);
  const providerList = await json(providersPath, { cookie: owner });
  const byKind = (left, right) => left.kind.localeCompare(right.kind);
  assert.deepEqual(providerList.providers.toSorted(byKind), [
    { kind: "openai", baseUrl: openaiBaseUrl, configured: true },
    { kind: "opper", baseUrl: opperBaseUrl, configured: true },
  ]);
  const model = "fixture-model";
  const provider = { kind: "openai", model };
  const testProvider = (kind) => `${providersPath}/${kind}/test`;
  const providerModels = (kind) => `${providersPath}/${kind}/models`;
  await write(providerModels("openai"), {}, 401);
  await write(providerModels("opper"), { cookie: requester.cookie }, 403);
  const openaiModels = await json(providerModels("openai"), { cookie: owner });
  assert.deepEqual(openaiModels, { models: ["fixture-model", "fixture-openai-tools"] });
  assert.deepEqual(await json(providerModels("opper"), { cookie: owner }),
    { models: ["fixture/model-alpha", "fixture/model-zeta"] });
  await write(testProvider("openai"), post({ model }, requester.cookie), 403);
  assert.deepEqual(await json(testProvider("openai"), post({ model }, owner)), { ok: true });
  assert.deepEqual(await json(testProvider("opper"), post({ model }, owner)), { ok: true });
  await write(testProvider("openai"), post({ model, baseUrl: opperBaseUrl }, owner), 400);
  await write(testProvider("openai"), post({ model, apiKey: "unexpected-client-key" }, owner), 400);

  const setup = {
    name: "sales", instructions: "Help with sales questions.", channelId: channel.id, enabled: true, provider, web: false,
    connectors: [],
  };
  await write(settingsPath, post(setup, requester.cookie), 403);
  await write(settingsPath, post({ ...setup, provider: { ...provider, baseUrl: opperBaseUrl } }, owner), 400);
  await write(settingsPath, post({ ...setup, provider: { ...provider, apiKey: "unexpected-client-key" } }, owner), 400);
  const configResult = await json(settingsPath, post(setup, owner), 201);
  const agentId = configResult.agent.id;
  const agentPath = `${settingsPath}/${agentId}`;
  assert.deepEqual(configResult.agent, {
    ...setup, id: agentId, channelIds: [channel.id], listenSubscriptions: [],
  });
  const savedSettings = await json(settingsPath, { cookie: owner });
  assert.deepEqual(savedSettings.providers.toSorted(byKind), providerList.providers.toSorted(byKind));
  assert.deepEqual(savedSettings.agents, [configResult.agent]);
  assert.ok(savedSettings.channels.some(({ id }) => id === channel.id));
  for (const payload of [providerList, configResult, savedSettings]) {
    assert.ok(!JSON.stringify(payload).includes(openaiKey) && !JSON.stringify(payload).includes(opperKey),
      "workspace settings only expose public provider metadata");
  }
  assert.deepEqual((await choices(requester.cookie)).agents, [{ id: agentId, name: "sales" }]);
  assert.equal((await choices(requester.cookie, defaultChannelId)).agents?.length ?? 0, 0);
  await write(`${channelPath}/references`, { cookie: outsider.cookie }, 404);
  const draft = (body, threadId = null, reference = true) => ({
    body, threadId, idempotencyKey: randomUUID(),
    references: reference ? [{ kind: "agent", id: agentId, start: 0, end: "@sales".length }] : [],
  });
  const send = async (input, cookie = requester.cookie) => (await json(messagePath, post(input, cookie))).message;

  const text = await send(draft("@sales a plain-text mention", null, false));
  assert.deepEqual(await getRuns(text.id), []);
  await write(`/api/chat/messages?channelId=${defaultChannelId}`,
    post(draft("@sales invalid channel"), requester.cookie), [400, 422]);

  const firstDraft = draft("@sales how should we follow up?");
  const root = await send(firstDraft);
  assert.deepEqual((await send(firstDraft)).id, root.id);
  const first = await status(root.id, "succeeded");
  assert.equal(first.canManage, true);
  assert.equal((await getRuns(root.id)).length, 1, "retrying the send does not enqueue a second run");
  await write(runPath(root.id), { cookie: outsider.cookie }, 404);
  assert.equal((await getRuns(root.id, owner))[0].canManage, false);
  const replies = await getThread(root.id);
  assert.deepEqual(replies.map(({ id, body, author }) => ({ id, body, name: author.name, kind: author.kind })), [
    { id: first.replyMessageId, body: sampleAnswer, name: "sales", kind: "agent" },
  ]);

  await t.test("the same agent runs in multiple assigned channels and loses access when removed", async () => {
    const { channel: secondary } = await json(channelsPath, post({ name: "agent-second", visibility: "private" }, owner), 201);
    await write(`${channelsPath}/${secondary.id}/members/${requester.id}`, { method: "PUT", cookie: owner }, 204);
    await write(agentPath, put({ ...setup, channelIds: [channel.id, channel.id] }, owner), 400);
    const assigned = { ...setup, channelIds: [channel.id, secondary.id] };
    const subscription = { channelId: secondary.id, events: ["channel_message", "thread_reply", "member_join", "reaction", "message_edit"] };
    for (const listenSubscriptions of [
      [{ ...subscription, channelId: defaultChannelId }],
      [subscription, subscription],
      [{ ...subscription, events: [] }],
      [{ ...subscription, events: ["unknown_event"] }],
      [{ ...subscription, events: ["thread_reply", "thread_reply"] }],
    ]) await write(agentPath, put({ ...assigned, listenSubscriptions }, owner), 400);
    const withListening = { ...assigned, listenSubscriptions: [{ ...subscription, events: subscription.events.toReversed() }] };
    const { agent } = await json(agentPath, put(withListening, owner));
    assert.deepEqual(agent.channelIds, [channel.id, secondary.id]);
    assert.deepEqual(agent.listenSubscriptions, [subscription]);
    assert.equal(agent.id, agentId);
    assert.deepEqual((await json(settingsPath, { cookie: owner })).agents, [agent]);
    assert.deepEqual((await json(agentPath, put(assigned, owner))).agent, agent);
    assert.deepEqual((await choices(requester.cookie)).agents, [{ id: agentId, name: "sales" }]);
    assert.deepEqual((await choices(requester.cookie, secondary.id)).agents, [{ id: agentId, name: "sales" }]);
    const otherPath = `/api/chat/messages?channelId=${secondary.id}`;
    const { message: otherRoot } = await json(otherPath, post(draft("@sales run in the other assigned channel"), requester.cookie));
    const otherRunPath = `${channelsPath}/${secondary.id}/threads/${otherRoot.id}/agent-runs`;
    let otherRun;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      otherRun = (await json(otherRunPath, { cookie: requester.cookie })).runs[0];
      if (otherRun?.status === "succeeded") break;
      await wait(80);
    }
    assert.equal(otherRun?.status, "succeeded", logs());
    const otherRoom = await json(`/api/chat?channelId=${secondary.id}`, { cookie: requester.cookie });
    assert.equal(otherRoom.messages.find(({ id }) => id === otherRun.replyMessageId)?.author.kind, "agent");
    assert.equal((await getThread(root.id)).length, 1, "the second channel's run replies only in that channel");
    const { agent: stopped } = await json(agentPath, put({ ...assigned, listenSubscriptions: [] }, owner));
    assert.deepEqual(stopped.listenSubscriptions, []);
    await json(agentPath, put(withListening, owner));
    const { agent: reassigned } = await json(agentPath, put(setup, owner));
    assert.deepEqual(reassigned.listenSubscriptions, []);
    assert.equal((await choices(requester.cookie, secondary.id)).agents?.length ?? 0, 0);
    await write(otherPath, post(draft("@sales after removing the assignment"), requester.cookie), [400, 422]);
    await json(agentPath, put(withListening, owner));
    await write(`${channelsPath}/${secondary.id}`, { method: "DELETE", cookie: owner, body: { name: secondary.name } }, 204);
    const [remaining] = (await json(settingsPath, { cookie: owner })).agents;
    assert.deepEqual(remaining.channelIds, [channel.id]);
    assert.deepEqual(remaining.listenSubscriptions, []);
  });

  const avatarSettingsPath = `${agentPath}/avatar`;
  const uploadAvatar = { method: "PUT", body: avatarImage, cookie: owner };
  await write(avatarSettingsPath, { ...uploadAvatar, cookie: requester.cookie }, 403);
  await write(avatarSettingsPath, { ...uploadAvatar, body: Buffer.from("<svg/>") }, 415);
  const { avatarId } = await json(avatarSettingsPath, uploadAvatar);
  assert.match(avatarId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await json(avatarSettingsPath, uploadAvatar), { avatarId });
  assert.equal((await json(settingsPath, { cookie: owner })).agents[0].avatarId, avatarId);
  assert.equal((await getThread(root.id))[0].author.avatarId, avatarId, "existing replies show the agent’s current avatar");
  const avatarPath = `/api/profile/avatars/${avatarId}`;
  await write(avatarPath, {}, 401);
  await write(avatarPath, { cookie: outsider.cookie }, 404);
  const image = await request(avatarPath, { cookie: requester.cookie });
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), avatarImage);

  assert.deepEqual(await json(avatarSettingsPath, { method: "DELETE", cookie: owner }), {});
  await write(avatarPath, { cookie: requester.cookie }, 404);
  assert.equal((await getThread(root.id))[0].author.avatarId, undefined);

  await t.test("listens only in opted-in channels, joins threads quietly, and stops when disabled", async () => {
    const storedRuns = async (messageId) => (await pool.query(
      `select id, status, reply_message_id, listen_event
        from built_in_agent_runs where trigger_message_id = $1 and listen_event is not null order by listen_event_sequence`, [messageId],
    )).rows;
    async function listeningRun(messageId, wanted, index = 0) {
      let run;
      for (let attempt = 0; attempt < 75; attempt += 1) {
        run = (await storedRuns(messageId))[index];
        if (run?.status === wanted) return run;
        if (["failed", "cancelled", "skipped", "succeeded"].includes(run?.status)) break;
        await wait(100);
      }
      assert.equal(run?.status, wanted, logs());
    }
    const plain = (body, threadId = null) => draft(body, threadId, false);
    const previous = await send(plain(listeningFixtures.previous));
    assert.deepEqual(await storedRuns(previous.id), []);
    await json(agentPath, put({ ...setup, channelIds: [channel.id, defaultChannelId],
      listenSubscriptions: [{ channelId: channel.id, events: ["channel_message", "thread_reply"] }], web: true,
      connectors: [{ url: connectorUrl, tools: ["customer_lookup"], token: connectorToken }],
    }, owner));
    try {
      const { message: elsewhere } = await json(`/api/chat/messages?channelId=${defaultChannelId}`,
        post(plain(listeningFixtures.root), requester.cookie));
      assert.deepEqual(await storedRuns(elsewhere.id), []);
      const input = plain(listeningFixtures.root);
      const postToChannel = await send(input);
      assert.equal((await send(input)).id, postToChannel.id);
      const firstListening = await listeningRun(postToChannel.id, "succeeded");
      const [firstReply] = await getThread(postToChannel.id);
      assert.equal(firstReply.id, firstListening.reply_message_id);
      assert.equal(firstReply.body, listeningFixtures.rootReply);
      assert.equal(firstReply.author.kind, "agent");
      assert.deepEqual(await storedRuns(firstReply.id), [], "agent posts do not trigger listening");
      assert.equal((await storedRuns(postToChannel.id)).length, 1, "idempotent sends enqueue once");

      const older = await send(plain(listeningFixtures.older, postToChannel.id));
      const followUp = await send(plain(listeningFixtures.followUp, postToChannel.id));
      assert.equal((await storedRuns(older.id))[0].status, "cancelled");
      const followUpRun = await listeningRun(followUp.id, "succeeded");
      assert.equal((await getThread(postToChannel.id)).find(({ id }) => id === followUpRun.reply_message_id)?.body,
        listeningFixtures.threadReply);
      for (const [body, expected] of [[listeningFixtures.quiet, "skipped"], [listeningFixtures.malformed, "failed"]]) {
        const message = await send(plain(body, postToChannel.id));
        assert.equal((await listeningRun(message.id, expected)).reply_message_id, null);
      }
      const stale = await send(plain(listeningFixtures.quiet));
      await pool.query("update built_in_agent_runs set created_at = clock_timestamp() - interval '6 minutes' where trigger_message_id = $1", [stale.id]);
      assert.equal((await listeningRun(stale.id, "cancelled")).reply_message_id, null);
      assert.deepEqual(await getRuns(postToChannel.id), [], "listening jobs add no run cards to the conversation");

      const mention = await send(draft("@sales explicit mention while listening", postToChannel.id));
      assert.deepEqual(await storedRuns(mention.id), []);
      await status(postToChannel.id, "succeeded", mention.id);
      const pending = await send(plain(listeningFixtures.revoke, postToChannel.id));
      await app.waitForSteeringRequest("listening-revoke");
      await json(agentPath, put({ ...setup, listenSubscriptions: [] }, owner));
      await app.releaseSteeringRequest("listening-revoke");
      assert.equal((await listeningRun(pending.id, "cancelled")).reply_message_id, null);
      const afterDisable = await send(plain(listeningFixtures.root));
      assert.deepEqual(await storedRuns(afterDisable.id), []);

      await json(agentPath, put({ ...setup,
        listenSubscriptions: [{ channelId: channel.id, events: ["message_edit", "reaction"] }],
      }, owner));
      const target = await send(plain(listeningFixtures.editOriginal));
      assert.deepEqual(await storedRuns(target.id), [], "an edit subscription does not wake the agent on the initial post");
      const targetPath = `${channelPath}/messages/${target.id}`;
      const edit = { method: "PATCH", cookie: requester.cookie, body: { body: listeningFixtures.editUpdated, expectedVersion: 0 } };
      await json(targetPath, edit);
      await json(targetPath, edit);
      const editRun = await listeningRun(target.id, "succeeded");
      assert.equal(editRun.listen_event.type, "message_edit");
      assert.equal((await getThread(target.id)).find(({ id }) => id === editRun.reply_message_id)?.body, listeningFixtures.editReply);
      const react = (reacted) => json(`${targetPath}/reactions`, post({ emoji: "👀", reacted }, requester.cookie));
      await react(true);
      await react(true);
      const added = await listeningRun(target.id, "succeeded", 1);
      assert.deepEqual(added.listen_event, { type: "reaction", emoji: "👀", added: true });
      assert.equal(added.reply_message_id, null);
      await react(false);
      await react(false);
      const removed = await listeningRun(target.id, "succeeded", 2);
      assert.deepEqual(removed.listen_event, { type: "reaction", emoji: "👀", added: false });
      assert.equal((await getThread(target.id)).find(({ id }) => id === removed.reply_message_id)?.body, listeningFixtures.reactionRemovedReply);
      const { reactions } = (await json(`/api/chat?channelId=${channel.id}`, { cookie: requester.cookie })).messages.find(({ id }) => id === target.id);
      assert.deepEqual(reactions, [{ emoji: "🎈", count: 1, reacted: false }]);
      assert.equal((await storedRuns(target.id)).length, 3, "retries and agent reactions do not trigger additional runs");
    } finally {
      await json(agentPath, put({ ...setup, listenSubscriptions: [] }, owner));
    }
  });

  const recovery = await send(draft("@sales fixture retry", root.id));
  const failed = await status(root.id, "failed", recovery.id);
  assert.ok(failed.error && !failed.error.includes(openaiKey));
  await write(action(root.id, failed.id, "retry"), post({}, owner), [403, 404]);
  await json(action(root.id, failed.id, "retry"), post({}, requester.cookie));
  const retried = await status(root.id, "succeeded", recovery.id);
  assert.equal(retried.id, failed.id);
  assert.equal((await getThread(root.id)).filter(({ id }) => id === retried.replyMessageId).length, 1);

  await t.test("steers running and queued runs with the same requester and thread", async () => {
    const { running, queued } = steeringFixtures;
    const active = await send(draft(`@sales ${running.request}`));
    await app.waitForSteeringRequest("running");
    const activeRun = await status(active.id, "running");

    let pending, pendingRun, otherRequester;
    try {
      const plain = await send(draft("@sales this is an ordinary reply with no agent reference", active.id, false));
      assert.equal(plain.steeredAgent, undefined);
      const followUp = draft(`@sales ${running.followUp}`, active.id);
      const steering = await send(followUp);
      assert.equal(steering.steeredAgent, true);
      assert.equal((await send(followUp)).steeredAgent, true, "an idempotent replay preserves the label");
      assert.equal((await getThread(active.id)).find(({ id }) => id === steering.id)?.steeredAgent, true);
      assert.deepEqual((await getRuns(active.id)).map(({ id }) => id), [activeRun.id]);

      otherRequester = await send(draft("@sales answer my separate question", active.id), owner);
      assert.equal(otherRequester.steeredAgent, undefined);
      assert.equal((await status(active.id, "queued", otherRequester.id, owner)).canManage, true);

      pending = await send(draft(`@sales ${queued.request}`));
      assert.equal(pending.steeredAgent, undefined, "a new channel post starts work in another thread");
      pendingRun = await status(pending.id, "queued");
      const queuedSteering = await send(draft(`@sales ${queued.beforeEdit}`, pending.id));
      const removed = await send(draft(`@sales ${queued.deleted}`, pending.id));
      const messageActions = (id) => `${channelPath}/messages/${id}`;
      const { message: edited } = await json(messageActions(queuedSteering.id), { method: "PATCH", cookie: requester.cookie,
        body: { body: `@sales ${queued.followUp}`, expectedVersion: 0, references: queuedSteering.references } });
      assert.equal(edited.steeredAgent, true, "the steering label survives editing");
      await write(messageActions(removed.id), { method: "DELETE", cookie: requester.cookie }, 204);
      assert.deepEqual((await getRuns(pending.id)).map(({ id }) => id), [pendingRun.id]);
    } finally {
      await app.releaseSteeringRequest("running");
    }

    const finished = await status(active.id, "succeeded");
    assert.equal(finished.id, activeRun.id);
    const otherFinished = await status(active.id, "succeeded", otherRequester.id, owner);
    assert.notEqual(otherFinished.id, activeRun.id);
    assert.deepEqual((await getThread(active.id)).filter(({ author }) => author.kind === "agent").map(({ body }) => body).sort(),
      [running.answer, sampleAnswer].sort(), "no stale answer is delivered when steering arrives before the reply is committed");

    const finishedPending = await status(pending.id, "succeeded");
    assert.equal(finishedPending.id, pendingRun.id);
    assert.deepEqual((await getThread(pending.id)).filter(({ author }) => author.kind === "agent").map(({ body }) => body),
      [queued.answer], "the queued run receives steering on its first model request");

    const after = await send(draft("@sales answer a new question after your reply", active.id));
    assert.equal(after.steeredAgent, undefined);
    assert.notEqual((await status(active.id, "succeeded", after.id)).id, activeRun.id);
    assert.equal((await getRuns(active.id)).length, 3);
  });

  await t.test("built-in work appears for a live viewer and clears when cancelled", async () => {
    const response = await request(`/api/chat/live?channelId=${channel.id}`, { cookie: requester.cookie });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let remaining = "";
    async function working(threadId, active) {
      while (true) {
        const boundary = remaining.indexOf("\n\n");
        if (boundary < 0) {
          const { value, done } = await reader.read();
          assert.equal(done, false, "the live stream closed before the working signal");
          remaining += value;
          continue;
        }
        const frame = remaining.slice(0, boundary);
        remaining = remaining.slice(boundary + 2);
        if (!frame.startsWith("event: typing\ndata: ")) continue;
        const event = JSON.parse(frame.slice("event: typing\ndata: ".length));
        if (event.threadId === threadId && event.active === active) return event;
      }
    }

    try {
      const hold = await send(draft("@sales fixture hold"));
      const running = await status(hold.id, "running");
      const started = await working(hold.id, true);
      assert.equal(started.channelId, channel.id);
      assert.equal(started.actor.kind, "agent");
      assert.equal(started.actor.name, "sales");
      await json(action(hold.id, running.id, "cancel"), post({}, requester.cookie));
      assert.deepEqual((await working(hold.id, false)).actor, started.actor);
      assert.equal((await status(hold.id, "cancelled")).replyMessageId, null);
      assert.deepEqual(await getThread(hold.id), []);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  const paused = await send(draft("@sales fixture hold before disabling"));
  await status(paused.id, "running");
  const disabled = await json(agentPath, put({ ...setup, enabled: false }, owner));
  assert.deepEqual(disabled.agent.provider, provider);
  await status(paused.id, "cancelled");
  assert.equal((await choices(requester.cookie)).agents?.length ?? 0, 0);
  await write(messagePath, post(draft("@sales disabled"), requester.cookie), [400, 422]);
  assert.equal((await getThread(root.id)).filter(({ id }) => id === first.replyMessageId).length, 1,
    "disabling the agent preserves its existing replies");

  const opperProvider = { kind: "opper", model };
  const connections = [
    { url: connectorUrl, tools: ["customer_lookup"] },
    { url: secondConnectorUrl, tools: ["customer_lookup"] },
  ];
  const connected = await json(agentPath, put({ ...setup, provider: opperProvider, connectors: [
    { ...connections[0], token: connectorToken }, { ...connections[1], token: secondConnectorToken },
  ] }, owner));
  assert.deepEqual(connected.agent.connectors, connections.map((connector) => ({ ...connector, hasToken: true })));
  assert.deepEqual((await json(agentPath, put({ ...setup, provider: opperProvider, connectors: connections }, owner))).agent,
    connected.agent, "editing connectors can retain the stored credentials for their exact URLs");
  const supportSetup = { ...setup, name: "support", instructions: "Help with support questions." };
  const { agent: support } = await json(settingsPath, post(supportSetup, owner), 201);
  await write(settingsPath, post(supportSetup, owner), 409);
  await write(agentPath, put(supportSetup, owner), 409);
  await write(agentPath, put({ ...setup, connectors: [connections[0], connections[0]] }, owner), 400);
  assert.notEqual(support.id, agentId);
  const list = await json(settingsPath, { cookie: owner });
  const byName = (left, right) => left.name.localeCompare(right.name);
  assert.deepEqual(list.agents.toSorted(byName), [connected.agent, support]);
  for (const payload of [connected, list]) {
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes(connectorToken) && !serialized.includes(secondConnectorToken));
  }
  assert.deepEqual((await choices(requester.cookie)).agents.toSorted(byName), [
    { id: agentId, name: "sales" }, { id: support.id, name: "support" },
  ]);

  const discover = (url, id) => post({ channelId: channel.id, url, ...(id && { agentId: id }) }, owner);
  for (const { url } of connections) {
    assert.deepEqual(await json(connectorToolsPath, discover(url, agentId)), connectorCatalog);
    await write(connectorToolsPath, discover(url, support.id), 502);
    await write(connectorToolsPath, discover(url), 502);
  }
  assert.deepEqual(await json(connectorToolsPath, discover(alternateConnectorUrl, agentId)), connectorCatalog);
  await write(connectorToolsPath, discover(connectorUrl, randomUUID()), 404);

  const stored = (await pool.query("select * from built_in_agent_settings where agent_id = $1", [agentId])).rows[0];
  assert.equal(Object.hasOwn(stored, "provider_key"), false);
  assert.equal(Object.hasOwn(stored, "provider_url"), false);
  const connectors = await pool.query("select url, token from built_in_agent_connectors where agent_id = $1 order by position", [agentId]);
  assert.deepEqual(connectors.rows.map(({ url }) => url), connections.map(({ url }) => url));
  for (const { token } of connectors.rows) assert.ok(token && ![connectorToken, secondConnectorToken].includes(token));
  const lookup = await send(draft("@sales fixture connector lookup"));
  const connectorRun = await status(lookup.id, "succeeded");
  assert.equal((await getThread(lookup.id)).find(({ id }) => id === connectorRun.replyMessageId)?.body,
    `${connectorAnswer} ${secondConnectorAnswer}`);

  await t.test("keeps thread context and the run clock outside reusable instructions and tools", async () => {
    const firstStarted = Date.now();
    const standalone = await send(draft(contextFixtures.root));
    await status(standalone.id, "succeeded");
    const first = await app.readAgentContext("root");
    const messageContext = (message, name) => ({
      author: { name, kind: "person" }, createdAt: message.createdAt,
      ...(message.editedAt && { editedAt: message.editedAt }), body: message.body,
    });
    function checkRunContext(context, threadId, runStarted) {
      assert.deepEqual(context.channel, { name: "agent-private", visibility: "private" });
      assert.equal(context.threadUrl, `${app.origin}/threads/${threadId}`);
      assert.equal(Object.keys(context).at(-1), "currentTime", "changing timestamps appear at the end of run input");
      assert.equal(context.currentTime.timezone, "UTC");
      assert.match(context.currentTime.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      const time = Date.parse(context.currentTime.timestamp);
      assert.ok(time >= runStarted && time <= Date.now(), "the clock is captured during the run attempt");
    }
    checkRunContext(first.context, standalone.id, firstStarted);
    assert.equal(first.context.thread, undefined, "a top-level request is not copied into the thread root");
    assert.deepEqual(first.context.precedingReplies, []);
    assert.deepEqual(first.context.request, messageContext(standalone, "Requester"));

    await write(`/api/chat/messages?channelId=${defaultChannelId}`,
      post(draft("Unrelated channel sentinel", null, false), owner));
    await send(draft("Unrelated thread sentinel", null, false), owner);
    const parent = await send(draft("Discussion root from the owner", null, false), owner);
    const earlier = await send(draft("First chronological reply", parent.id, false));
    const previousQuestion = await send(draft("@sales give an earlier answer", parent.id));
    const previousRun = await status(parent.id, "succeeded", previousQuestion.id);
    const previousAnswer = (await getThread(parent.id)).find(({ id }) => id === previousRun.replyMessageId);
    const later = await send(draft("Second chronological reply before editing", parent.id, false), owner);
    const { message: edited } = await json(`${channelPath}/messages/${later.id}`, { method: "PATCH", cookie: owner,
      body: { body: "Second chronological reply after editing", expectedVersion: 0, references: [] } });
    assert.ok(edited.editedAt);
    const secondStarted = Date.now();
    const trigger = await send(draft(contextFixtures.reply, parent.id));
    await status(parent.id, "succeeded", trigger.id);
    const second = await app.readAgentContext("reply");
    checkRunContext(second.context, parent.id, secondStarted);
    assert.notEqual(first.context.currentTime.timestamp, second.context.currentTime.timestamp);
    assert.deepEqual(second.context.thread, messageContext(parent, "Workspace owner"));
    assert.deepEqual(second.context.precedingReplies, [messageContext(earlier, "Requester"), messageContext(previousQuestion, "Requester"),
      { ...messageContext(previousAnswer, "sales"), author: { name: "sales", kind: "agent" } }, messageContext(edited, "Workspace owner")]);
    assert.deepEqual(second.context.request, messageContext(trigger, "Requester"));
    assert.doesNotMatch(JSON.stringify(second.context), /Unrelated (?:thread|channel) sentinel/);

    assert.match(first.instructions, /Help with sales questions\./);
    assert.match(first.instructions, /Eldstad/);
    assert.equal(first.instructions, second.instructions, "separate runs on the same agent use byte-identical instructions");
    assert.ok(first.tools.length > 0, "the agent call includes its configured MCP tools");
    assert.deepEqual(first.tools, second.tools, "separate runs use the same ordered tool definitions");
    for (const { context, instructions } of [first, second]) {
      for (const dynamic of [context.currentTime.timestamp, context.threadUrl, context.request.body, context.request.createdAt]) {
        assert.ok(!instructions.includes(dynamic), "dynamic run data belongs in user input");
      }
    }
  });

  await t.test("delivers steering alongside the tool result on the next model call", async () => {
    const { tool } = steeringFixtures;
    const active = await send(draft(`@sales ${tool.request}`));
    await app.waitForSteeringRequest("tool");
    const started = await status(active.id, "running");
    try {
      const steering = await send(draft(`@sales ${tool.followUp}`, active.id));
      assert.equal(steering.steeredAgent, true);
    } finally {
      await app.releaseSteeringRequest("tool");
    }
    const finished = await status(active.id, "succeeded");
    assert.equal(finished.id, started.id);
    assert.deepEqual((await getRuns(active.id)).map(({ id }) => id), [started.id]);
    assert.equal((await getThread(active.id)).find(({ id }) => id === finished.replyMessageId)?.body, tool.answer);
  });

  const bothDraft = draft("@sales @support @sales fixture two agents");
  const supportStart = bothDraft.body.indexOf("@support");
  const repeatStart = bothDraft.body.lastIndexOf("@sales");
  bothDraft.references.push(
    { kind: "agent", id: support.id, start: supportStart, end: supportStart + "@support".length },
    { kind: "agent", id: agentId, start: repeatStart, end: repeatStart + "@sales".length },
  );
  const both = await send(bothDraft);
  assert.equal((await send(bothDraft)).id, both.id);
  for (const name of ["sales", "support"]) await status(both.id, "succeeded", both.id, requester.cookie, name);
  assert.deepEqual((await getRuns(both.id)).map(({ name }) => name).sort(), ["sales", "support"]);
  assert.deepEqual((await getThread(both.id)).map(({ author }) => author.name).sort(), ["sales", "support"]);

  await t.test("links, scopes, saves and refreshes an OAuth connection for one agent and MCP server", async () => {
    const startInput = { channelId: channel.id, url: oauthServer };
    const startPath = `${connectorOAuthPath}/start`;
    await write(startPath, post(startInput), 401);
    await write(startPath, post(startInput, requester.cookie), 403);
    await write(startPath, post({ ...startInput, url: "http://oauth-crm.eldstad.example.test/mcp" }, owner), 400);

    async function startOAuth(agentId) {
      const { flowId, authorizationUrl } = await json(startPath, post({ ...startInput, ...(agentId && { agentId }) }, owner));
      assert.match(flowId, /^[a-z\d-]{36}$/i);
      const authorize = new URL(authorizationUrl);
      assert.equal(authorize.origin, oauthIssuer);
      assert.equal(authorize.pathname, oauthAuthorizationPath);
      assert.equal(authorize.searchParams.get("response_type"), "code");
      assert.equal(authorize.searchParams.get("resource"), oauthServer);
      assert.equal(authorize.searchParams.get("scope"), oauthScope);
      assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
      assert.match(authorize.searchParams.get("client_id") ?? "", /^oauth-fixture-client-/);
      const state = authorize.searchParams.get("state");
      const challenge = authorize.searchParams.get("code_challenge");
      assert.ok(state && state.length >= 32);
      assert.match(challenge ?? "", /^[A-Za-z0-9_-]{43}$/);
      const callback = new URL(authorize.searchParams.get("redirect_uri"));
      assert.equal(callback.origin, app.origin);
      assert.equal(callback.pathname, oauthCallbackPath);
      callback.searchParams.set("code", `fixture-code-${challenge}`);
      callback.searchParams.set("state", state);
      callback.searchParams.set("iss", oauthIssuer);
      const poll = `${connectorOAuthPath}/${flowId}`;
      assert.equal((await json(poll, { cookie: owner })).status, "pending");
      return { flowId, callback, poll };
    }

    const metadata = await json("/.well-known/eldstad-mcp-client");
    assert.deepEqual(metadata.redirect_uris, [new URL(oauthCallbackPath, app.origin).href]);
    assert.equal(metadata.token_endpoint_auth_method, "none");

    const { flowId, callback, poll } = await startOAuth();
    await write(poll, { cookie: outsider.cookie }, [403, 404]);
    await authorizeOAuth(callback, outsider.cookie, [400, 403, 404]);
    await authorizeOAuth(callback, owner, [403], "cors");
    const response = await authorizeOAuth(callback, owner);
    assert.match(response.headers["content-type"] ?? "", /^text\/html/);
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    assert.ok(!response.body.includes(callback.searchParams.get("code")));
    assert.doesNotMatch(logs(), /fixture-code-/, "the callback query is omitted from application logs");
    assert.equal((await json(poll, { cookie: owner })).status, "connected");
    await authorizeOAuth(callback, owner, [400, 404, 409, 410]);
    const oauthTools = { ...startInput, auth: "oauth", oauthFlowId: flowId };
    await write(connectorToolsPath, post({ ...oauthTools, url: alternateConnectorUrl }, owner), [400, 403, 404, 409, 422]);
    await write(connectorToolsPath, post({ ...oauthTools, agentId: support.id }, owner), [400, 403, 404, 409, 422]);
    assert.deepEqual(await json(connectorToolsPath, post(oauthTools, owner)), connectorCatalog);

    const connector = { url: oauthServer, tools: ["customer_lookup"], auth: "oauth" };
    const payload = { ...setup, name: "oauth-sales", instructions: "Help the team with the OAuth CRM.", connectors: [connector] };
    const create = { ...payload, connectors: [{ ...connector, oauthFlowId: flowId }] };
    const { agent: oauthAgent } = await json(settingsPath, post(create, owner), 201);
    const oauthAgentPath = `${settingsPath}/${oauthAgent.id}`;
    const display = { url: oauthServer, tools: connector.tools, hasToken: false, oauthStatus: "connected" };
    assert.deepEqual(oauthAgent.connectors, [display]);
    await write(settingsPath, post({ ...create, name: "oauth-replay" }, owner), [400, 403, 404, 409, 422]);
    assert.deepEqual((await json(oauthAgentPath, put(payload, owner))).agent.connectors, [display]);
    const savedTools = { ...startInput, auth: "oauth", agentId: oauthAgent.id };
    assert.deepEqual(await json(connectorToolsPath, post(savedTools, owner)), connectorCatalog);
    await write(connectorToolsPath, post({ ...savedTools, agentId: support.id }, owner), [400, 403, 404, 409, 422]);

    async function lookupOAuth(expectedAnswer) {
      const message = draft("@oauth-sales fixture OAuth lookup", null, false);
      message.references = [{ kind: "agent", id: oauthAgent.id, start: 0, end: "@oauth-sales".length }];
      const root = await send(message);
      const run = await status(root.id, "succeeded");
      assert.equal((await getThread(root.id)).find(({ id }) => id === run.replyMessageId)?.body, expectedAnswer);
    }
    await lookupOAuth(oauthAnswer);

    const reconnect = await startOAuth(oauthAgent.id);
    await authorizeOAuth(reconnect.callback, owner);
    assert.equal((await json(reconnect.poll, { cookie: owner })).status, "connected");
    const updated = await json(oauthAgentPath, put({
      ...payload, connectors: [{ ...connector, oauthFlowId: reconnect.flowId }],
    }, owner));
    assert.deepEqual(updated.agent.connectors, [display]);
    await lookupOAuth(oauthRefreshedAnswer);
    await lookupOAuth(oauthRefreshedAnswer);

    const settings = await json(settingsPath, { cookie: owner });
    assert.deepEqual(settings.agents.find(({ id }) => id === oauthAgent.id)?.connectors, [display]);
    for (const serialized of [JSON.stringify(settings), JSON.stringify(updated), logs()]) {
      assert.doesNotMatch(serialized, /oauth-fixture-(?:access|refresh)-|fixture-code-/,
        "connector tokens and callback codes stay out of responses and logs");
    }

    const revoked = await startOAuth(oauthAgent.id);
    await authorizeOAuth(revoked.callback, owner);
    await json(oauthAgentPath, put({
      ...payload, connectors: [{ ...connector, oauthFlowId: revoked.flowId }],
    }, owner));
    await write(connectorToolsPath, post(savedTools, owner), 409);
    const revokedSettings = await json(settingsPath, { cookie: owner });
    assert.equal(revokedSettings.agents.find(({ id }) => id === oauthAgent.id)?.connectors[0].oauthStatus, "reconnect");
    await write(connectorToolsPath, post(savedTools, owner), 409);

    const removed = await json(oauthAgentPath, put({ ...payload, enabled: false, connectors: [] }, owner));
    assert.deepEqual(removed.agent.connectors, []);
  });

  const webSettings = await json(agentPath, put({ ...setup, provider: opperProvider, web: true }, owner));
  assert.deepEqual(webSettings.agent.provider, opperProvider);
  assert.deepEqual(webSettings.agent.connectors, []);
  await write(connectorToolsPath, discover(connectorUrl, agentId), 502);
  const web = await send(draft("@sales fixture public source"));
  const webRun = await status(web.id, "succeeded");
  assert.equal((await getThread(web.id)).find(({ id }) => id === webRun.replyMessageId)?.body, publicPageAnswer);

  const revoked = await send(draft("@sales fixture hold before membership is revoked"));
  await status(revoked.id, "running");
  await write(`${channelPath}/members/${requester.id}`, { method: "DELETE", cookie: owner }, 204);
  await write(runPath(revoked.id), { cookie: requester.cookie }, 404);
  assert.equal((await status(revoked.id, "cancelled", revoked.id, owner)).replyMessageId, null);

  const personalModel = { kind: "opper", model: "fixture/model-alpha" };
  await write(personalModelPath, {}, 401);
  await write(personalModelPath, { cookie: outsider.cookie }, 403);
  await write(personalModelPath, put({ provider: personalModel }, outsider.cookie), 403);
  await write(personalModelPath, put({ provider: { kind: "unknown", model } }, owner), 400);
  await write(personalModelPath, put({ provider: { kind: "openai", model: "model\nother" } }, owner), 400);
  await write(personalModelPath, put({ provider: { ...personalModel, apiKey: "client-key" } }, owner), 400);
  assert.deepEqual(await json(personalModelPath, put({ provider: { ...personalModel, model: ` ${personalModel.model} ` } }, owner)),
    { provider: personalModel });

  await app.close();
  app = await launch();
  const restartedOwner = await signIn("owner@example.test");
  assert.deepEqual(await json(personalModelPath, { cookie: restartedOwner }), { provider: personalModel });
  const personalPath = "/api/personal-agent";
  const requestPersonalAgent = () => post({ question: "What are the beacons?", idempotencyKey: randomUUID() }, restartedOwner);
  assert.equal((await json(personalPath, { cookie: restartedOwner })).available, false);
  await write(`${personalPath}/runs`, requestPersonalAgent(), 503);
  await write(personalModelPath, put({ provider: { kind: "opper", model } }, restartedOwner), 422);
  assert.deepEqual(await json(personalModelPath, { cookie: restartedOwner }), { provider: personalModel });
  const restartedProviders = await json(providersPath, { cookie: restartedOwner });
  assert.deepEqual(restartedProviders.providers.find(({ kind }) => kind === "opper"),
    { kind: "opper", baseUrl: opperBaseUrl, configured: false });
  await write(`/api/workspace/members/${outsider.id}/role`,
    { method: "PATCH", body: { role: "admin" }, cookie: restartedOwner });
  const administrator = await signIn("outsider@example.test");
  const workspaceSettingsPath = "/api/workspace/settings";
  const updateCommunitySettings = (settings, cookie = restartedOwner, expected = 200) => json(workspaceSettingsPath, {
    method: "PATCH", cookie, body: { name: "Agent workflow", defaultChannelId, ...settings },
  }, expected);
  await write(personalModelPath, { cookie: administrator }, 403);
  await write(personalModelPath, put({ provider: personalModel }, administrator), 403);
  const restoredPersonalModel = { kind: "openai", model: personalAgentModel };
  assert.deepEqual(await json(personalModelPath, put({ provider: restoredPersonalModel }, restartedOwner)),
    { provider: restoredPersonalModel });
  assert.equal((await json(personalPath, { cookie: restartedOwner })).available, true);
  const { run: afterModelChange } = await json(`${personalPath}/runs`, requestPersonalAgent(), 202);
  const updatedRunPath = `${personalPath}/runs/${afterModelChange.id}`;
  for (let check = 0; check < 100; check += 1) {
    const { run } = await json(updatedRunPath, { cookie: restartedOwner });
    if (run.status === "succeeded") break;
    assert.notEqual(run.status, "failed", `${JSON.stringify(run)}\n${logs()}`);
    await wait(80);
  }
  assert.equal((await json(updatedRunPath, { cookie: restartedOwner })).run.status, "succeeded", logs());
  await write(`${channelPath}/members/${outsider.id}`, { method: "PUT", cookie: restartedOwner }, 204);
  await write(connectorToolsPath, post(discoverConnector, administrator), 403);
  assert.deepEqual((await json(settingsPath, { cookie: administrator })).agents, []);
  await write(avatarSettingsPath, { ...uploadAvatar, cookie: administrator }, 404);
  assert.deepEqual(await json(providersPath, { cookie: administrator }), restartedProviders);
  assert.deepEqual(await json(providerModels("openai"), { cookie: administrator }), openaiModels);
  await write(providerModels("opper"), { cookie: restartedOwner }, 422);
  assert.deepEqual(await json(testProvider("openai"), post({ model }, administrator)), { ok: true });
  await write(testProvider("opper"), post({ model }, restartedOwner), 422);
  const unconfigured = { ...setup, provider: { kind: "opper", model } };
  await write(agentPath, put(unconfigured, restartedOwner), 422);
  assert.equal((await json(agentPath, put({ ...unconfigured, enabled: false }, restartedOwner))).agent.enabled, false);
  assert.deepEqual((await choices(restartedOwner)).agents, [{ id: support.id, name: "support" }]);

  const guestId = randomUUID();
  const guestEmail = "guest@example.test";
  const { hashPassword } = await import(requireServer.resolve("better-auth/crypto"));
  await pool.query('insert into "user" (id,name,email,"emailVerified") values ($1,$2,$3,true)', [guestId, "Guest", guestEmail]);
  await pool.query('insert into account (id,"userId","accountId","providerId",password) values ($1,$2,$2,$3,$4)',
    [randomUUID(), guestId, "credential", await hashPassword(password)]);
  await pool.query("insert into guest_channel_access (user_id,channel_id,joined_sequence,read_through) select $1,id,event_sequence,event_sequence from channels where id=$2",
    [guestId, channel.id]);
  const guest = await signIn(guestEmail);
  const supportAvatar = await json(`${settingsPath}/${support.id}/avatar`, { ...uploadAvatar, cookie: restartedOwner });
  const supportAvatarPath = `/api/profile/avatars/${supportAvatar.avatarId}`;
  await write(supportAvatarPath, { cookie: guest }, 404);
  const guestDraft = draft("@support draft a welcome for the guest", null, false);
  guestDraft.references = [{ kind: "agent", id: support.id, start: 0, end: "@support".length }];
  const { message: visibleRoot } = await json(messagePath, post(guestDraft, restartedOwner));
  const visibleRun = await status(visibleRoot.id, "succeeded", visibleRoot.id, restartedOwner);
  const guestThread = await json("/api/guest/chat", { cookie: guest });
  assert.equal(guestThread.messages.find(({ id }) => id === visibleRun.replyMessageId)?.author.avatarId, supportAvatar.avatarId);
  await write(supportAvatarPath, { cookie: guest });

  await t.test("a channel MCP write is visible and approvable only by its requester", async () => {
    const { agent: audit } = await json(settingsPath, post({
      ...setup, name: "review-actions", connectors: [{ url: connectorUrl, token: connectorToken }],
    }, restartedOwner), 201);
    const mention = "@review-actions";
    const input = draft(`${mention} ${writeQuestion}`, null, false);
    input.references = [{ kind: "agent", id: audit.id, start: 0, end: mention.length }];
    const root = await send(input, administrator);
    const pending = await status(root.id, "waiting_approval", root.id, administrator);
    assert.deepEqual(pending.approval.arguments, writeArguments);
    assert.equal((await getRuns(root.id, restartedOwner)).find(({ id }) => id === pending.id)?.approval, undefined);
    assert.deepEqual(await app.observedWrites(), []);
    const approvalPath = action(root.id, pending.id, "approval");
    const decision = { approvalId: pending.approval.id, decision: "approve" };
    await write(approvalPath, post(decision, restartedOwner), 404);
    await json(approvalPath, post(decision, administrator));
    const finished = await status(root.id, "succeeded", root.id, administrator);
    const chat = await json(`/api/chat?channelId=${channel.id}`, { cookie: administrator });
    assert.equal(chat.messages.find(({ id }) => id === finished.replyMessageId)?.body, writeAnswer);
    assert.deepEqual(await app.observedWrites(), [writeArguments]);
  });
  await t.test("manual edits and agent revisions produce the exact approved send", async () => {
    const mailbox = { url: draftConnectorUrl, auth: "bearer", token: connectorToken };
    await json(personalConnectorsPath, put({ connectors: [mailbox] }, restartedOwner));
    const { run: queued } = await json("/api/personal-agent/runs", post({
      question: editDraftQuestion, idempotencyKey: randomUUID(),
    }, restartedOwner), 202);
    const personalPath = `/api/personal-agent/runs/${queued.id}`;
    async function personalStatus(wanted) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const { run } = await json(personalPath, { cookie: restartedOwner });
        if (run.status === wanted) return run;
        assert.notEqual(run.status, "failed", JSON.stringify(run));
        await wait(100);
      }
      assert.fail(`The draft did not enter ${wanted}.\n${logs()}`);
    }
    const { approval } = await personalStatus("waiting_approval");
    assert.deepEqual(approval.arguments, fixtureMessage);
    assert.deepEqual(approval.draft.fields.map(({ key }) => key).sort(), ["body", "subject", "to"]);
    const edits = { to: ["edited@example.test"], subject: "My subject", body: "My draft." };
    const revision = { approvalId: approval.id, instructions: "Make the wording clearer.", edits };
    const decision = { approvalId: approval.id, decision: "approve" };
    await write(`${personalPath}/approval/draft`, post(revision, administrator), 404);
    await write(`${personalPath}/approval`, post({ ...decision, edits: { account: "other-account" } }, restartedOwner), 422);
    await write(`${personalPath}/approval`, post({ ...decision, edits: { to: ["not an address"] } }, restartedOwner), 422);
    const proposed = await json(`${personalPath}/approval/draft`, post(revision, restartedOwner));
    assert.deepEqual(proposed.edits, { ...edits, body: "Revised: My draft.", subject: "Revised: My subject" });
    assert.deepEqual((await personalStatus("waiting_approval")).approval, approval, "a revision remains a proposal");
    assert.deepEqual(await app.observedEmail(), []);
    const final = { ...proposed.edits, body: proposed.edits.body + " My final edit." };
    await json(`${personalPath}/approval`, post({ ...decision, edits: final }, restartedOwner));
    assert.equal((await personalStatus("succeeded")).answer, fixtureDraftSent);
    assert.deepEqual(await app.observedEmail(), [{ ...fixtureMessage, ...final }]);
    await write(`${personalPath}/approval/draft`, post(revision, restartedOwner), 409);

    const { agent: sender } = await json(settingsPath, post({
      ...setup, name: "review-drafts", connectors: [mailbox],
    }, restartedOwner), 201);
    const mention = "@review-drafts";
    const input = draft(`${mention} ${editDraftQuestion}`, null, false);
    input.references = [{ kind: "agent", id: sender.id, start: 0, end: mention.length }];
    const root = await send(input, administrator);
    const pending = await status(root.id, "waiting_approval", root.id, administrator);
    const approvalPath = action(root.id, pending.id, "approval");
    const channelRevision = { ...revision, approvalId: pending.approval.id };
    await write(`${approvalPath}/draft`, post(channelRevision, restartedOwner), 404);
    const channelDraft = await json(`${approvalPath}/draft`, post(channelRevision, administrator));
    assert.deepEqual(channelDraft, proposed);
    await json(approvalPath, post({ approvalId: pending.approval.id, decision: "approve", edits: channelDraft.edits }, administrator));
    const reply = await status(root.id, "succeeded", root.id, administrator);
    const channelChat = await json(`/api/chat?channelId=${channel.id}`, { cookie: administrator });
    assert.equal(channelChat.messages.find(({ id }) => id === reply.replyMessageId)?.body, fixtureDraftSent);
    assert.deepEqual(await app.observedEmail(), [{ ...fixtureMessage, ...final }, { ...fixtureMessage, ...channelDraft.edits }]);
  });

  await t.test("a workflow button starts its agent with the submitted fields and uses existing MCP approval", async () => {
    const { agent: followUp } = await json(settingsPath, post({
      ...setup, name: "sales-workflows", instructions: "Handle sales workflow requests.",
      connectors: [{ url: connectorUrl, token: connectorToken }],
    }, restartedOwner), 201);
    const workflowPath = `${channelPath}/workflows`;
    const account = randomUUID();
    const outcome = randomUUID();
    const input = {
      agentId: followUp.id, label: "Log sales follow-up", prompt: workflowWritePrompt,
      enabled: true, placement: "header", audience: "members",
      fields: [
        { id: account, label: "Account", kind: "short_text", required: true },
        { id: outcome, label: "Outcome", kind: "choice", required: true, options: ["Reviewed", "Needs follow-up"] },
      ],
    };
    await write(workflowPath, post(input, requester.cookie), 404);
    await write(`${channelPath}/members/${requester.id}`, { method: "PUT", cookie: restartedOwner }, 204);
    await write(workflowPath, post(input, requester.cookie), 403);
    const created = await json(workflowPath, post(input, restartedOwner), 201);
    const workflow = created.workflows.find(({ label }) => label === input.label);
    assert.equal(workflow.prompt, workflowWritePrompt);
    const memberView = (await json(workflowPath, { cookie: requester.cookie })).workflows.find(({ id }) => id === workflow.id);
    assert.equal(memberView.canStart, true);
    assert.equal(memberView.prompt, undefined);
    const definitionPath = `${workflowPath}/${workflow.id}`;
    const startPath = `${definitionPath}/runs`;
    const beforeWrites = await app.observedWrites();
    const submission = { idempotencyKey: randomUUID(), values: { [account]: "Contoso", [outcome]: "Reviewed" } };
    await write(definitionPath, put(input, requester.cookie), 403);
    await json(definitionPath, put({ ...input, audience: "managers" }, restartedOwner));
    assert.ok(!(await json(workflowPath, { cookie: requester.cookie })).workflows.some(({ id }) => id === workflow.id));
    await write(startPath, post(submission, requester.cookie), 403);
    await json(definitionPath, put(input, restartedOwner));
    await write(startPath, post({ ...submission, values: {} }, requester.cookie), 400);
    await write(startPath, post({ ...submission, values: { [account]: "Contoso", [outcome]: "Unknown" } }, requester.cookie), 400);
    const setPostingPolicy = (postingPolicy) => json(channelPath, { method: "PATCH", cookie: restartedOwner,
      body: { name: channel.name, description: channel.description, postingPolicy } });
    await setPostingPolicy("moderators");
    const restrictedWorkflows = await json(workflowPath, { cookie: requester.cookie });
    assert.ok(!restrictedWorkflows.workflows.some(({ id, canStart }) => id === workflow.id && canStart));
    await write(startPath, post(submission, requester.cookie), 403);
    await setPostingPolicy("everyone");
    const [started, repeated] = await Promise.all([
      json(startPath, post(submission, requester.cookie), 201),
      json(startPath, post(submission, requester.cookie), 201),
    ]);
    assert.deepEqual(repeated, started);
    await write(startPath, post({ ...submission, values: { ...submission.values, [account]: "Fabrikam" } }, requester.cookie), 409);
    const { threadId, runId } = started;
    const pending = await status(threadId, "waiting_approval", threadId, requester.cookie, followUp.name);
    assert.equal(pending.id, runId);
    assert.deepEqual(pending.approval.arguments, writeArguments);
    assert.deepEqual(await app.observedWrites(), beforeWrites);
    const approvalPath = action(threadId, runId, "approval");
    const decision = { approvalId: pending.approval.id, decision: "approve" };
    await write(approvalPath, post(decision, restartedOwner), 404);
    await json(approvalPath, post(decision, requester.cookie));
    const finished = await status(threadId, "succeeded", threadId, requester.cookie, followUp.name);
    const { messages } = await json(`/api/chat?channelId=${channel.id}`, { cookie: requester.cookie });
    const root = messages.find(({ id }) => id === threadId);
    assert.equal(root.author.id, requester.id);
    for (const item of [input.label, "Contoso", "Reviewed"]) assert.ok(root.body.includes(item));
    assert.ok(!root.body.includes(workflowWritePrompt));
    assert.deepEqual(root.references ?? [], []);
    const reply = messages.find(({ id }) => id === finished.replyMessageId);
    assert.equal(reply.author.id, followUp.id);
    assert.equal(reply.threadId, threadId);
    assert.equal(reply.body, writeAnswer);
    assert.deepEqual(await app.observedWrites(), [...beforeWrites, writeArguments]);

    await write(`${channelPath}/messages/${threadId}`, { method: "DELETE", cookie: requester.cookie }, 204);
    const { rows: [deleted] } = await pool.query("select workflow_input from built_in_agent_runs where id = $1", [runId]);
    assert.equal(deleted.workflow_input, null);

    await updateCommunitySettings({ communityMode: true });
    try {
      assert.deepEqual(await json(workflowPath, { cookie: restartedOwner }), { workflows: [], availableAgents: [], canManage: false });
      await write(startPath, post({ ...submission, idempotencyKey: randomUUID() }, requester.cookie), 403);
      await updateCommunitySettings({ communityChannelAgentsEnabled: true });
      assert.deepEqual(await json(workflowPath, { cookie: restartedOwner }), { workflows: [], availableAgents: [], canManage: false });
      await write(startPath, post({ ...submission, idempotencyKey: randomUUID() }, requester.cookie), 403);
    } finally {
      await updateCommunitySettings({ communityMode: false, communityChannelAgentsEnabled: false });
    }
  });

  await t.test("community owners can opt in to channel agents while personal agents stay off", async () => {
    const config = { ...setup, name: "community-support", instructions: "Help members with support questions.",
      connectors: [{ url: connectorUrl, token: connectorToken }] };
    const { agent: external } = await json("/api/agents", post({ name: "External support", channelIds: [channel.id] }, restartedOwner), 201);
    const optIn = { communityChannelAgentsEnabled: true };
    const optOut = { communityChannelAgentsEnabled: false };
    const community = await updateCommunitySettings({ communityMode: true });
    assert.equal(community.workspace.communityMode, true);
    assert.equal(Boolean(community.workspace.communityChannelAgentsEnabled), false);

    try {
      assert.deepEqual((await choices(requester.cookie)).agents ?? [], []);
      await write(settingsPath, post(config, restartedOwner), 403);
      await updateCommunitySettings(optIn, administrator, 403);

      assert.equal((await updateCommunitySettings(optIn)).workspace.communityChannelAgentsEnabled, true);
      const { workspace } = await json(channelsPath, { cookie: requester.cookie });
      assert.equal(workspace.communityMode, true);
      assert.equal(workspace.communityChannelAgentsEnabled, true);
      assert.deepEqual(await json(providersPath, { cookie: administrator }), restartedProviders);
      await write(settingsPath, post(config, requester.cookie), 403);
      const { agent } = await json(settingsPath, post(config, restartedOwner), 201);
      assert.ok((await choices(requester.cookie)).agents.some(({ id }) => id === agent.id));
      assert.ok(!(await choices(requester.cookie)).agents.some(({ id }) => id === external.id));
      assert.ok(!(await choices(requester.cookie, defaultChannelId)).agents?.some(({ id }) => id === agent.id));

      const mention = ({ id, name }) => ({
        ...draft(`@${name} Where can I get help?`, null, false),
        references: [{ kind: "agent", id, start: 0, end: name.length + 1 }],
      });
      await write(messagePath, post(mention(external), requester.cookie), 403);
      const root = await send(mention(agent));
      const run = await status(root.id, "succeeded", root.id, requester.cookie, agent.name);
      const reply = (await getThread(root.id)).find(({ id }) => id === run.replyMessageId);
      assert.equal(reply?.author.id, agent.id);
      assert.equal(reply?.body, sampleAnswer);

      for (const cookie of [restartedOwner, requester.cookie]) {
        assert.equal((await json(personalPath, { cookie })).available, false);
        await write(`${personalPath}/runs`, post({ question: "Can you help me?", idempotencyKey: randomUUID() }, cookie), 503);
      }
      await write(personalModelPath, { cookie: restartedOwner }, 403);
      await write(personalModelPath, put({ provider: restoredPersonalModel }, restartedOwner), 403);

      const held = await send({ ...mention(agent), body: `@${agent.name} fixture hold` });
      await status(held.id, "running");
      const disabled = await updateCommunitySettings(optOut);
      assert.equal(disabled.workspace.communityMode, true);
      assert.equal(Boolean(disabled.workspace.communityChannelAgentsEnabled), false);
      await status(held.id, "cancelled");
      assert.deepEqual(await getThread(held.id), []);
      assert.deepEqual((await choices(requester.cookie)).agents ?? [], []);
      await write(messagePath, post(mention(agent), requester.cookie), 403);
      assert.equal((await json(personalPath, { cookie: restartedOwner })).available, false);
    } finally {
      await updateCommunitySettings({ communityMode: false, ...optOut });
    }
    assert.equal((await json(personalPath, { cookie: restartedOwner })).available, true);
  });

  await t.test("one agent schedules independent channel digests and honors community opt-out", async () => {
    const { channel: digestRoom } = await json(channelsPath,
      post({ name: "daily-digests", visibility: "workspace" }, restartedOwner), 201);
    const { channel: releaseRoom } = await json(channelsPath,
      post({ name: "release-digests", visibility: "workspace" }, restartedOwner), 201);
    const timeZone = "Europe/Stockholm";
    const timeFormat = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
    const schedule = { channelId: digestRoom.id, recurrence: "daily", time: timeFormat.format(Date.now() + 12 * 60 * 60_000),
      timeZone, paused: false, prompt: scheduledChannelFixture.prompt };
    const releaseSchedule = { ...schedule, channelId: releaseRoom.id, time: timeFormat.format(Date.now() + 18 * 60 * 60_000),
      prompt: scheduledChannelFixture.release.prompt };
    const agentConfig = { ...setup, name: "eldstad-digest", channelId: digestRoom.id, channelIds: [digestRoom.id, releaseRoom.id],
      instructions: scheduledChannelFixture.instructions, connectors: [{ url: scheduledChannelFixture.connector, token: connectorToken }] };
    const config = { ...agentConfig, schedules: [schedule, releaseSchedule] };
    const messages = async (channelId, cookie) => (await json(`/api/chat?channelId=${channelId}`, { cookie })).messages;
    const agentMessages = async (channelId, cookie) => (await messages(channelId, cookie)).filter(({ author }) => author.kind === "agent");
    const optOut = { communityChannelAgentsEnabled: false };
    let digestSettingsPath;

    async function waitForPosts(channelId) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const posts = await agentMessages(channelId, restartedOwner);
        if (posts.length) return posts;
        await wait(100);
      }
      assert.fail(`The scheduled agent did not publish to ${channelId}.\n${logs()}`);
    }

    await updateCommunitySettings({ communityMode: true });
    try {
      await write(`/api/chat/messages?channelId=${digestRoom.id}`,
        post({ body: scheduledChannelFixture.topic, threadId: null, idempotencyKey: randomUUID() }, restartedOwner));
      await write(`/api/chat/messages?channelId=${releaseRoom.id}`,
        post({ body: scheduledChannelFixture.release.topic, threadId: null, idempotencyKey: randomUUID() }, restartedOwner));
      await write(settingsPath, post(config, restartedOwner), 403);
      await updateCommunitySettings({ communityChannelAgentsEnabled: true });
      await write(settingsPath, post(config, requester.cookie), 403);
      await write(settingsPath, post({ ...config, schedules: [schedule, { ...schedule, channelId: defaultChannelId }] }, restartedOwner), 400);
      await write(settingsPath, post({ ...config, schedules: [schedule, { ...schedule, time: releaseSchedule.time }] }, restartedOwner), 400);
      const { agent } = await json(settingsPath, post(config, restartedOwner), 201);
      digestSettingsPath = `${settingsPath}/${agent.id}`;
      const digestRunsPath = scheduleRunsPath(agent.id, digestRoom.id);
      const releaseRunsPath = scheduleRunsPath(agent.id, releaseRoom.id);
      const readSchedule = async (channelId) => (await json(settingsPath, { cookie: restartedOwner })).agents
        .find(({ id }) => id === agent.id).schedules.find((saved) => saved.channelId === channelId);
      const scheduleRow = async (channelId) => (await pool.query(
        "select next_run_at, occurrence_id, claim_id, claim_until, last_run_at, last_succeeded_for from channel_agent_schedules where agent_id = $1 and channel_id = $2",
        [agent.id, channelId])).rows[0];
      assert.equal(agent.schedules.length, 2);
      for (const draft of config.schedules) {
        const { nextRunAt, lastRun, ...savedSchedule } = agent.schedules.find(({ channelId }) => channelId === draft.channelId);
        assert.deepEqual(savedSchedule, draft);
        assert.equal(lastRun ?? null, null);
        assert.ok(Date.parse(nextRunAt) > Date.now());
      }
      const initialRelease = await scheduleRow(releaseRoom.id);
      const { agent: paused } = await json(digestSettingsPath,
        put({ ...config, schedules: [{ ...schedule, paused: true }, releaseSchedule] }, restartedOwner));
      assert.equal(paused.schedules.find(({ channelId }) => channelId === digestRoom.id).nextRunAt, null);
      assert.deepEqual(await scheduleRow(releaseRoom.id), initialRelease, "pausing the daily digest does not change the release schedule");
      await json(digestSettingsPath, put(config, restartedOwner));

      const forceDue = async (channelId, when) => {
        const { rowCount } = await pool.query("update channel_agent_schedules set next_run_at = $1 where agent_id = $2 and channel_id = $3",
          [when, agent.id, channelId]);
        assert.equal(rowCount, 1);
      };
      const due = new Date(Date.now() - 90_000);
      await forceDue(digestRoom.id, due);
      let occurrenceId;
      let activeRun;
      try {
        await app.waitForSteeringRequest("channel-digest-first");
        activeRun = await waitForScheduledRun(digestRunsPath, restartedOwner, ({ status }) => status === "running");
        assert.equal(activeRun.scheduledFor, due.toISOString());
        assert.ok(Date.parse(activeRun.startedAt) >= due.getTime());
        assert.equal(activeRun.finishedAt ?? undefined, undefined);
        assert.equal(activeRun.messageId ?? undefined, undefined);
        assert.deepEqual((await messages(digestRoom.id, restartedOwner)).map(({ body }) => body), [scheduledChannelFixture.topic],
          "an in-flight schedule does not create a placeholder message");
        occurrenceId = (await scheduleRow(digestRoom.id)).occurrence_id;
        assert.deepEqual(await scheduleRow(releaseRoom.id), initialRelease, "claiming one channel leaves the other channel untouched");
        const { Kysely, PostgresDialect } = requireServer("kysely");
        const { claimChannelAgentSchedule } = await import("../apps/server/dist/store-channel-agent-schedules.js");
        const competitor = new Kysely({ dialect: new PostgresDialect({ pool }) });
        assert.equal(await claimChannelAgentSchedule(competitor), undefined, "another worker cannot claim the active occurrence");
      } finally {
        await app.releaseSteeringRequest("channel-digest-first");
      }

      const first = await waitForPosts(digestRoom.id);
      assert.equal(first.length, 1, logs());
      assert.equal(first[0].threadId, null);
      const { id: authorId, name: authorName, kind } = first[0].author;
      assert.deepEqual({ authorId, authorName, kind }, { authorId: agent.id, authorName: agent.name, kind: "agent" });
      assert.equal(first[0].body, scheduledChannelFixture.digest);
      assert.deepEqual(await agentMessages(digestRoom.id, requester.cookie), first);
      assert.deepEqual(await agentMessages(releaseRoom.id, requester.cookie), []);
      const digestRun = await waitForScheduledRun(digestRunsPath, restartedOwner, ({ id, status }) => id === activeRun.id && status === "succeeded");
      assert.equal(digestRun.trigger, "schedule");
      assert.equal(digestRun.messageId, first[0].id);
      assert.equal(digestRun.provider, "openai");
      assert.equal(digestRun.model, model);
      assert.equal(digestRun.turns, 2);
      assert.equal(digestRun.maxTurns, scheduledRunBudget.maxTurns);
      assert.equal(digestRun.timeoutMs, scheduledRunBudget.timeoutMs);
      assert.equal(digestRun.error, undefined);
      assert.ok(Date.parse(digestRun.finishedAt) >= Date.parse(digestRun.startedAt));

      const trace = await json(`${digestRunsPath}/${digestRun.id}`, { cookie: restartedOwner });
      assert.deepEqual(trace.run, digestRun);
      assert.deepEqual(trace.events.filter(({ type }) => type === "model_started").map(({ turn }) => turn), [1, 2]);
      assert.deepEqual(trace.events.filter(({ type }) => type === "model_finished").map(({ turn, outcome }) => [turn, outcome]),
        [[1, "succeeded"], [2, "succeeded"]]);
      assert.deepEqual(trace.events.filter(({ type }) => type === "tool_started").map(({ tool }) => tool), ["list_commits"]);
      assert.deepEqual(trace.events.filter(({ type }) => type === "tool_finished").map(({ tool, outcome }) => [tool, outcome]),
        [["list_commits", "succeeded"]]);
      assertSafeScheduledTrace(trace);
      await write(digestRunsPath, { cookie: requester.cookie }, 403);
      await write(`${digestRunsPath}/${digestRun.id}`, { cookie: requester.cookie }, 403);
      await write(scheduleRunsPath(agent.id, defaultChannelId), { cookie: restartedOwner }, 404);
      assert.deepEqual(await json(releaseRunsPath, { cookie: restartedOwner }), { runs: [] });
      await write(`${releaseRunsPath}/${digestRun.id}`, { cookie: restartedOwner }, 404);
      assert.deepEqual(await scheduleRow(releaseRoom.id), initialRelease, "finishing one channel leaves the other schedule untouched");
      assert.equal((await pool.query("select id from messages where agent_id = $1 and idempotency_key = $2", [agent.id, occurrenceId])).rows[0]?.id,
        first[0].id, "the published message uses the scheduled occurrence as its idempotency key");
      const afterFirst = await readSchedule(digestRoom.id);
      assert.ok(Date.parse(afterFirst.nextRunAt) > Date.now());
      assert.ok(Date.parse(afterFirst.lastRun.at) > 0);
      assert.equal(afterFirst.lastRun.error, undefined);

      await forceDue(releaseRoom.id, new Date(Date.now() - 45_000));
      const releasePosts = await waitForPosts(releaseRoom.id);
      assert.equal(releasePosts.length, 1, logs());
      assert.equal(releasePosts[0].threadId, null);
      assert.equal(releasePosts[0].author.id, agent.id);
      assert.equal(releasePosts[0].body, scheduledChannelFixture.release.digest);
      assert.deepEqual(await agentMessages(releaseRoom.id, requester.cookie), releasePosts);
      assert.deepEqual(await agentMessages(digestRoom.id, requester.cookie), first);
      assert.deepEqual(await readSchedule(digestRoom.id), afterFirst);

      const afterUnassigning = await json(digestSettingsPath, put({ ...agentConfig, channelIds: [digestRoom.id] }, restartedOwner));
      assert.deepEqual(afterUnassigning.agent.schedules, [afterFirst], "omitting schedules keeps the schedule for the assigned channel");
      assert.equal(await scheduleRow(releaseRoom.id), undefined, "unassigning a channel removes only that schedule");

      const repeatDue = new Date(Date.now() - 30_000);
      await forceDue(digestRoom.id, repeatDue);
      let repeatingRun;
      try {
        await app.waitForSteeringRequest("channel-digest-repeat");
        repeatingRun = await waitForScheduledRun(digestRunsPath, restartedOwner,
          ({ status, scheduledFor }) => status === "running" && scheduledFor === repeatDue.toISOString());
        await updateCommunitySettings(optOut);
      } finally {
        await app.releaseSteeringRequest("channel-digest-repeat");
      }
      let claim;
      for (let attempt = 0; attempt < 80; attempt++) {
        claim = (await scheduleRow(digestRoom.id))?.claim_id;
        if (!claim) break;
        await wait(100);
      }
      assert.ok(!claim, `The opted-out run still holds its claim.\n${logs()}`);
      const interrupted = await waitForScheduledRun(digestRunsPath, restartedOwner,
        ({ status, id }) => status === "interrupted" && id === repeatingRun.id);
      assert.equal(interrupted.error.code, "access_revoked");
      assert.equal(interrupted.messageId ?? undefined, undefined);
      assert.ok(Date.parse(interrupted.finishedAt) >= Date.parse(interrupted.startedAt));
      assert.deepEqual(await agentMessages(digestRoom.id, requester.cookie), first, "opting out during the next run prevents another post");
      const deleted = await json(digestSettingsPath, put({ ...agentConfig, channelIds: [digestRoom.id], enabled: false, schedules: [] }, restartedOwner));
      assert.deepEqual(deleted.agent.schedules ?? [], []);
      assert.equal((await pool.query("select 1 from channel_agent_schedules where agent_id = $1", [agent.id])).rowCount, 0);
      digestSettingsPath = undefined;
    } finally {
      if (digestSettingsPath) await json(digestSettingsPath, put({ ...agentConfig, enabled: false, schedules: [] }, restartedOwner));
      await updateCommunitySettings({ communityMode: false, ...optOut });
    }
  });

  async function assertRunLeaseCoversTimeout(run) {
    const { rows: [lease] } = await pool.query(
      `select attempt.started_at, attempt.lease_until, schedule.claim_until
       from channel_agent_schedule_runs attempt
       left join channel_agent_schedules schedule on schedule.claim_id = attempt.id
       where attempt.id = $1`, [run.id]);
    assert.ok(lease?.lease_until, "the running attempt has a lease");
    assert.ok(lease.lease_until - lease.started_at >= run.timeoutMs, "the running lease covers the configured timeout");
    if (run.trigger === "schedule") assert.deepEqual(lease.claim_until, lease.lease_until);
  }

  async function createScheduledTraceFixture(roomName, report, cookie, runLimits) {
    const { channel: room } = await json(channelsPath, post({ name: roomName, visibility: "workspace" }, cookie), 201);
    const timeZone = "Europe/Stockholm";
    const time = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" })
      .format(Date.now() + 12 * 60 * 60_000);
    await write(`/api/chat/messages?channelId=${room.id}`, post({ body: report.topic, threadId: null, idempotencyKey: randomUUID() }, cookie));
    const config = { ...setup, name: roomName, channelId: room.id, instructions: scheduledChannelFixture.instructions,
      connectors: [{ url: scheduledChannelFixture.connector, token: connectorToken }],
      schedules: [{ channelId: room.id, recurrence: "daily", time, timeZone, paused: false, prompt: report.prompt }],
      ...(runLimits && { runLimits }) };
    const { agent } = await json(settingsPath, post(config, cookie), 201);
    const due = new Date(Date.now() - 90_000);
    const { rowCount } = await pool.query("update channel_agent_schedules set next_run_at = $1 where agent_id = $2 and channel_id = $3",
      [due, agent.id, room.id]);
    assert.equal(rowCount, 1);
    return { room, agent, due, config, path: scheduleRunsPath(agent.id, room.id) };
  }

  await t.test("channel schedules record and enforce each agent's saved run limits", async () => {
    const report = scheduledChannelFixture.exhausted;
    const runLimits = { maxTurns: 3, timeoutSeconds: 240 };
    const { room, agent, due, config, path } = await createScheduledTraceFixture("exhausted-digests", report, restartedOwner, runLimits);
    const agentPath = `${settingsPath}/${agent.id}`;
    const { runLimits: _initialLimits, ...legacyConfig } = config;
    const currentAgent = async () => (await json(settingsPath, { cookie: restartedOwner })).agents.find(({ id }) => id === agent.id);
    try {
      let active;
      try {
        await app.waitForSteeringRequest("channel-digest-turn-limit");
        active = await waitForScheduledRun(path, restartedOwner, ({ status }) => status === "running");
        assert.equal(active.maxTurns, runLimits.maxTurns);
        assert.equal(active.timeoutMs, runLimits.timeoutSeconds * 1_000);
        await assertRunLeaseCoversTimeout(active);
      } finally {
        await app.releaseSteeringRequest("channel-digest-turn-limit");
      }

      const failed = await waitForScheduledRun(path, restartedOwner, ({ id, status }) => id === active.id && status === "failed");
      assert.equal(failed.scheduledFor, due.toISOString());
      assert.equal(failed.provider, "openai");
      assert.equal(failed.model, model);
      assert.equal(failed.turns, runLimits.maxTurns);
      assert.equal(failed.maxTurns, runLimits.maxTurns);
      assert.equal(failed.timeoutMs, runLimits.timeoutSeconds * 1_000);
      assert.equal(failed.error.code, "turn_limit");
      assert.ok(failed.error.message.length > 0);
      assert.equal(failed.messageId ?? undefined, undefined);
      assert.ok(Date.parse(failed.finishedAt) >= Date.parse(failed.startedAt));
      const trace = await json(`${path}/${failed.id}`, { cookie: restartedOwner });
      assert.deepEqual(trace.run, failed);
      assert.deepEqual(trace.events.filter(({ type }) => type === "model_started").map(({ turn }) => turn), [1, 2, 3]);
      const lookups = trace.events.filter(({ type }) => type === "tool_finished");
      assert.ok(lookups.some(({ tool, outcome }) => tool === "list_commits" && outcome === "succeeded"));
      assertSafeScheduledTrace(trace);

      assert.deepEqual(agent.runLimits, runLimits);
      for (const invalid of [
        { maxTurns: 0, timeoutSeconds: null },
        { maxTurns: 101, timeoutSeconds: null },
        { maxTurns: 1.5, timeoutSeconds: null },
        { maxTurns: null, timeoutSeconds: 4 },
        { maxTurns: null, timeoutSeconds: 601 },
        { maxTurns: null, timeoutSeconds: "240" },
        null,
      ]) {
        const error = await json(agentPath, put({ ...legacyConfig, runLimits: invalid }, restartedOwner), 400);
        assert.equal(error.message, "Check the agent name, instructions, provider, and channels.");
      }
      assert.deepEqual((await currentAgent()).runLimits, runLimits);
      const unchanged = await json(agentPath, put(legacyConfig, restartedOwner));
      assert.deepEqual(unchanged.agent.runLimits, runLimits, "saving through an older client preserves the overrides");
      const resetTime = await json(agentPath, put({ ...legacyConfig, runLimits: { maxTurns: 3, timeoutSeconds: null } }, restartedOwner));
      assert.deepEqual(resetTime.agent.runLimits, { maxTurns: 3, timeoutSeconds: null });
      const shortTimeout = { maxTurns: null, timeoutSeconds: 5 };
      const timeoutConfig = { ...legacyConfig, runLimits: shortTimeout,
        schedules: [{ ...legacyConfig.schedules[0], prompt: report.timeoutPrompt, paused: true }] };
      const updated = await json(agentPath, put(timeoutConfig, restartedOwner));
      assert.deepEqual(updated.agent.runLimits, shortTimeout);
      assert.deepEqual((await currentAgent()).runLimits, shortTimeout);

      const { run: queued } = await json(`${path}/test`, post({ idempotencyKey: randomUUID() }, restartedOwner), 202);
      assert.equal(queued.maxTurns, scheduledRunBudget.maxTurns);
      assert.equal(queued.timeoutMs, 5_000);
      try {
        await app.waitForSteeringRequest("channel-digest-timeout");
        const timedOut = await waitForScheduledRun(path, restartedOwner, ({ id, status }) => id === queued.id && status === "failed");
        assert.equal(timedOut.timeoutMs, 5_000);
        assert.equal(timedOut.error.code, "run_timeout");
        assert.equal(timedOut.messageId, undefined);
        const timeoutTrace = await json(`${path}/${timedOut.id}`, { cookie: restartedOwner });
        assert.equal(timeoutTrace.preview, undefined);
        assertSafeScheduledTrace(timeoutTrace);
      } finally {
        await app.releaseSteeringRequest("channel-digest-timeout");
      }

      const cleared = await json(agentPath, put({ ...timeoutConfig, runLimits: { maxTurns: null, timeoutSeconds: null } }, restartedOwner));
      assert.equal(cleared.agent.runLimits, undefined);
      assert.equal((await currentAgent()).runLimits, undefined);
      const chat = await json(`/api/chat?channelId=${room.id}`, { cookie: restartedOwner });
      assert.deepEqual(chat.messages.map(({ body }) => body), [report.topic]);
    } finally {
      await json(agentPath, put({ ...legacyConfig, enabled: false, schedules: [] }, restartedOwner));
    }
  });

  await t.test("a schedule test stays private until its requester publishes it once", async () => {
    await app.close();
    app = await launch(opperKey);
    const report = scheduledChannelFixture.preview;
    const { room, agent, config, path } = await createScheduledTraceFixture("preview-digests", report, restartedOwner);
    const agentPath = `${settingsPath}/${agent.id}`;
    const testPath = `${path}/test`;
    const detailPath = (run) => `${path}/${run.id}`;
    const publishPath = (run) => `${detailPath(run)}/publish`;
    const chat = async (cookie) => (await json(`/api/chat?channelId=${room.id}`, { cookie })).messages;
    const scheduleState = async () => (await pool.query(
      "select next_run_at, occurrence_id, claim_id, last_run_at, last_error, last_succeeded_for from channel_agent_schedules where agent_id = $1 and channel_id = $2",
      [agent.id, room.id])).rows[0];
    const previewLimits = { maxTurns: 9, timeoutSeconds: 240 };
    const pausedConfig = { ...config, provider: { kind: "opper", model: "fixture/model-alpha" }, web: true, runLimits: previewLimits,
      instructions: `${config.instructions} Read ${scheduledPreviewPages.source}.`,
      schedules: [{ ...config.schedules[0], prompt: report.testPrompt, paused: true }] };
    let manager = restartedOwner;
    try {
      const scheduled = await waitForScheduledRun(path, manager, ({ status }) => status === "succeeded");
      assert.equal(scheduled.trigger, "schedule");
      const { agent: paused } = await json(agentPath, put(pausedConfig, manager));
      assert.equal(paused.schedules[0].nextRunAt, null);
      assert.ok(paused.schedules[0].lastRun.at);
      const savedSchedule = await scheduleState();
      const initialMessages = await chat(requester.cookie);
      assert.deepEqual(initialMessages.map(({ body }) => body), [report.topic, report.digest]);

      const input = { idempotencyKey: randomUUID() };
      await write(testPath, post(input, requester.cookie), 403);
      const { run: queued } = await json(testPath, post(input, manager), 202);
      assert.equal(queued.trigger, "test");
      assert.equal(queued.status, "queued");
      assert.equal(queued.maxTurns, previewLimits.maxTurns);
      assert.equal(queued.timeoutMs, previewLimits.timeoutSeconds * 1_000);
      try {
        assert.equal((await json(testPath, post(input, manager), 202)).run.id, queued.id, "retrying a test request keeps its run ID");
        await app.waitForSteeringRequest("channel-digest-preview");
        await waitForScheduledRun(path, manager, ({ id, status }) => id === queued.id && status === "running");
        const running = await json(detailPath(queued), { cookie: manager });
        assert.equal(running.run.maxTurns, queued.maxTurns);
        assert.equal(running.run.timeoutMs, queued.timeoutMs);
        await assertRunLeaseCoversTimeout(running.run);
        assert.equal(running.preview, undefined);
        assert.ok(running.events.some(({ type, tool, outcome }) => type === "tool_finished" && tool === "list_commits" && outcome === "succeeded"));
        assertSafeScheduledTrace(running);
        await write(publishPath(queued), post({}, manager), 409);
        assert.deepEqual(await chat(requester.cookie), initialMessages);
      } finally {
        await app.releaseSteeringRequest("channel-digest-preview");
      }

      const testRun = await waitForScheduledRun(path, manager, ({ id, status }) => id === queued.id && status === "succeeded");
      assert.equal(testRun.trigger, "test");
      assert.equal(testRun.turns, 6);
      assert.equal(testRun.maxTurns, queued.maxTurns);
      assert.equal(testRun.timeoutMs, queued.timeoutMs);
      assert.equal(testRun.messageId, undefined);
      assert.equal(testRun.publishedAt, undefined);
      const preview = await json(detailPath(testRun), { cookie: manager });
      assert.deepEqual(preview.run, testRun);
      assert.deepEqual(preview.preview, { body: report.testDigest, canPublish: true });
      assertSafeScheduledTrace(preview);
      const { source, pull, blocked, failed } = scheduledPreviewPages;
      assert.deepEqual(preview.events.filter(({ page }) => page).map(({ outcome, page }) => ({ outcome, page })), [
        { outcome: "succeeded", page: { url: source.split("?")[0] } },
        { outcome: "succeeded", page: { url: pull.split("?")[0] } },
        { outcome: "blocked", page: { url: new URL(blocked).origin, reason: "link_not_allowed" } },
        { outcome: "failed", page: { url: failed.split("?")[0], reason: "fetch_failed" } },
      ]);
      assert.ok(!JSON.stringify(await json(path, { cookie: manager })).includes(report.testDigest), "test listings expose metadata only");
      assert.deepEqual(await scheduleState(), savedSchedule, "running a test leaves the saved schedule and last result unchanged");
      assert.deepEqual(await chat(requester.cookie), initialMessages);
      await write(detailPath(testRun), { cookie: requester.cookie }, 403);
      await write(publishPath(testRun), post({}, requester.cookie), 403);

      const publications = await Promise.all([json(publishPath(testRun), post({}, manager)), json(publishPath(testRun), post({}, manager))]);
      const { run: publish } = publications[0];
      assert.deepEqual(publications[1].run, publish);
      assert.deepEqual((await json(publishPath(testRun), post({}, manager))).run, publish);
      assert.equal(publish.id, testRun.id);
      assert.ok(Date.parse(publish.publishedAt) >= Date.parse(testRun.finishedAt));
      const publishedTrace = await json(detailPath(testRun), { cookie: manager });
      assert.deepEqual(publishedTrace.run, publish);
      assert.equal(publishedTrace.preview, undefined);
      assertSafeScheduledTrace(publishedTrace);
      const publishedMessages = await chat(requester.cookie);
      assert.deepEqual(publishedMessages.slice(0, -1), initialMessages);
      const publishedMessage = publishedMessages.at(-1);
      assert.equal(publishedMessage.id, publish.messageId);
      assert.equal(publishedMessage.threadId, null);
      assert.equal(publishedMessage.author.id, agent.id);
      assert.equal(publishedMessage.body, report.testDigest);
      assert.deepEqual(await scheduleState(), savedSchedule, "publishing a test keeps the regular schedule and last result unchanged");

      await json(agentPath, put({ ...pausedConfig, enabled: false }, manager));
      const { run: disabled } = await json(testPath, post({ idempotencyKey: randomUUID() }, manager), 202);
      await waitForScheduledRun(path, manager, ({ id, status }) => id === disabled.id && status === "succeeded");
      const savedPreview = await json(detailPath(disabled), { cookie: manager });
      assert.deepEqual(savedPreview.preview, { body: report.testDigest, canPublish: false });
      await write(publishPath(disabled), post({}, manager), 409);
      assert.deepEqual(await chat(requester.cookie), publishedMessages);

      await json(agentPath, put({ ...pausedConfig, schedules: [{ ...pausedConfig.schedules[0], prompt: report.prompt }] }, manager));
      const available = await json(detailPath(disabled), { cookie: manager });
      assert.deepEqual(available.preview, { body: savedPreview.preview.body, canPublish: true });
      const { run: publishedSnapshot } = await json(publishPath(disabled), post({}, manager));
      assert.equal(publishedSnapshot.id, disabled.id);
      assert.deepEqual((await json(publishPath(disabled), post({}, manager))).run, publishedSnapshot);
      const afterSnapshot = await chat(requester.cookie);
      assert.deepEqual(afterSnapshot.slice(0, -1), publishedMessages);
      assert.equal(afterSnapshot.at(-1)?.id, publishedSnapshot.messageId);
      assert.equal(afterSnapshot.at(-1)?.body, savedPreview.preview.body);
      assert.deepEqual((await json(detailPath(disabled), { cookie: manager })).events, savedPreview.events);

      await json(`${channelsPath}/${room.id}/ownership`, put({ memberId: outsider.id }, manager));
      manager = administrator;
      assert.deepEqual((await json(path, { cookie: manager })).runs.map(({ id }) => id), [scheduled.id]);
      assert.equal((await json(detailPath(scheduled), { cookie: manager })).run.id, scheduled.id);
      await write(detailPath(disabled), { cookie: manager }, 404);
      await write(publishPath(disabled), post({}, manager), 404);
    } finally {
      await json(agentPath, put({ ...pausedConfig, enabled: false, schedules: [] }, manager));
    }
  });

  await t.test("channel support intake keeps one case thread and checks caller permissions", async () => {
    const requesterCookie = requester.cookie;
    const { channel: intakeRoom } = await json(channelsPath, post({ name: "support-intake", visibility: "private" }, restartedOwner), 201);
    const roomPath = channelsPath + "/" + intakeRoom.id;
    const workflowPath = roomPath + "/support-workflow";
    const casesPath = workflowPath + "/cases";
    await write(roomPath + "/members/" + requester.id, { method: "PUT", cookie: restartedOwner }, 204);
    const botConfig = { ...setup, name: "support-intake", channelId: intakeRoom.id };
    const { agent: intakeBot } = await json(settingsPath, post(botConfig, restartedOwner), 201);
    const workflow = {
      agentId: intakeBot.id, label: "Open a support case", placement: "header", audience: "managers", askImpact: true, enabled: true,
    };
    const submission = {
      idempotencyKey: randomUUID(), subject: "Export is blocked", description: "The team cannot export the report.", impact: "team",
    };
    const statusChange = (action, cookie) => ({ method: "PATCH", body: { action }, cookie });

    await write(workflowPath, { cookie: administrator }, 404);
    await write(workflowPath, put(workflow, requesterCookie), 403);
    const saved = await json(workflowPath, put(workflow, restartedOwner));
    assert.deepEqual(saved.availableAgents, [{ id: intakeBot.id, name: intakeBot.name }]);
    assert.equal(saved.canManage, true);
    assert.equal(saved.canStart, true);
    const originalWorkflowId = saved.workflow.id;
    assert.deepEqual(saved.workflows, [saved.workflow]);
    assert.equal((await json(workflowPath, { cookie: requesterCookie })).canStart, false);
    await write(casesPath, post(submission, requesterCookie), 403);

    const memberWorkflow = { ...workflow, audience: "members" };
    await json(workflowPath, put(memberWorkflow, restartedOwner));
    assert.equal((await json(workflowPath, { cookie: requesterCookie })).canStart, true);
    await write(casesPath, post({ ...submission, impact: undefined }, requesterCookie), 400);
    const setPostingPolicy = (postingPolicy) => json(roomPath, { method: "PATCH", cookie: restartedOwner,
      body: { name: intakeRoom.name, description: intakeRoom.description, postingPolicy } });
    await setPostingPolicy("moderators");
    assert.equal((await json(workflowPath, { cookie: requesterCookie })).canStart, false);
    await write(casesPath, post(submission, requesterCookie), 403);
    await setPostingPolicy("everyone");
    const [created, retried] = await Promise.all([
      json(casesPath, post(submission, requesterCookie), 201),
      json(casesPath, post(submission, requesterCookie), 201),
    ]);
    assert.deepEqual(retried, created);
    const { supportCase } = created;
    assert.equal(supportCase.status, "open");
    assert.equal(supportCase.requester.id, requester.id);
    assert.equal(supportCase.workflowId, originalWorkflowId);
    assert.equal(supportCase.canManage, false);
    const transitionPath = casesPath + "/" + supportCase.threadId;
    await write(casesPath, post({ ...submission, subject: "Changed subject" }, requesterCookie), 409);
    await write(transitionPath, statusChange("assign", requesterCookie), 403);
    await write(transitionPath, statusChange("resolve", restartedOwner), 409);
    const assigned = await json(transitionPath, statusChange("assign", restartedOwner));
    assert.equal(assigned.supportCase.status, "in_progress");
    assert.equal(assigned.supportCase.assignee.name, "Workspace owner");
    assert.deepEqual(await json(transitionPath, statusChange("assign", restartedOwner)), assigned);
    const resolved = await json(transitionPath, statusChange("resolve", restartedOwner));
    assert.equal(resolved.supportCase.status, "resolved");
    assert.deepEqual(await json(transitionPath, statusChange("resolve", restartedOwner)), resolved);

    const { messages } = await json("/api/chat?channelId=" + intakeRoom.id, { cookie: requesterCookie });
    assert.equal(messages.find(({ id }) => id === supportCase.threadId)?.author.id, intakeBot.id);
    assert.equal(messages.filter(({ threadId }) => threadId === null).length, 1);
    assert.deepEqual(messages.filter(({ threadId }) => threadId === supportCase.threadId).map(({ body }) => body),
      ["Support is looking into this case.", "Support marked this case resolved."]);
    const resolvedForRequester = { supportCase: { ...resolved.supportCase, canManage: false } };
    assert.deepEqual((await json(workflowPath, { cookie: requesterCookie })).cases, [resolvedForRequester.supportCase]);
    await json(workflowPath, put({ ...memberWorkflow, enabled: false }, restartedOwner));
    await write(casesPath, post({ ...submission, idempotencyKey: randomUUID() }, requesterCookie), 409);
    assert.deepEqual(await json(casesPath, post(submission, requesterCookie), 201), resolvedForRequester);

    const outageBotConfig = { ...botConfig, name: "support-outage" };
    const { agent: outageBot } = await json(settingsPath, post(outageBotConfig, restartedOwner), 201);
    const outageWorkflow = { ...workflow, agentId: outageBot.id, label: "Report outage", placement: "menu", askImpact: false };
    await write(workflowPath, post(outageWorkflow, requesterCookie), 403);
    const both = await json(workflowPath, post(outageWorkflow, restartedOwner), 201);
    const outageWorkflowId = both.workflows[1].id;
    const outagePath = workflowPath + "/" + outageWorkflowId;
    assert.notEqual(outageWorkflowId, originalWorkflowId);
    assert.equal(both.workflow.id, originalWorkflowId, "the legacy workflow still refers to the original entry");
    assert.deepEqual(both.workflows.map(({ label, placement, canStart }) => ({ label, placement, canStart })), [
      { label: "Open a support case", placement: "header", canStart: false },
      { label: "Report outage", placement: "menu", canStart: true },
    ]);
    const outageSubmission = { ...submission, workflowId: outageWorkflowId, idempotencyKey: randomUUID(), impact: undefined };
    await write(casesPath, post(outageSubmission, requesterCookie), 403);
    await write(channelPath + "/support-workflow/" + outageWorkflowId, put(outageWorkflow, restartedOwner), 404);
    await write(channelPath + "/support-workflow/cases", post(outageSubmission, restartedOwner), 404);

    const memberOutageWorkflow = { ...outageWorkflow, audience: "members" };
    await json(outagePath, put(memberOutageWorkflow, restartedOwner));
    const forRequester = await json(workflowPath, { cookie: requesterCookie });
    assert.deepEqual(forRequester.workflows.map(({ canStart, canManage }) => ({ canStart, canManage })), [
      { canStart: false, canManage: false }, { canStart: true, canManage: false },
    ]);
    await write(casesPath, post({ ...outageSubmission, impact: "service" }, requesterCookie), 400);
    await write(casesPath, post({ ...submission, workflowId: outageWorkflowId }, requesterCookie), 409);
    const outageCase = await json(casesPath, post(outageSubmission, requesterCookie), 201);
    assert.equal(outageCase.supportCase.workflowId, outageWorkflowId);
    assert.equal(outageCase.supportCase.workflowLabel, "Report outage");
    assert.deepEqual(await json(casesPath, post(outageSubmission, requesterCookie), 201), outageCase);

    await json(outagePath, put({ ...memberOutageWorkflow, agentId: intakeBot.id, label: "Outage response" }, restartedOwner));
    const outageTransitionPath = casesPath + "/" + outageCase.supportCase.threadId;
    const outageBotPath = settingsPath + "/" + outageBot.id;
    await json(outageBotPath, put({ ...outageBotConfig, enabled: false }, restartedOwner));
    const outageOwnerView = await json(workflowPath, { cookie: restartedOwner });
    assert.equal(outageOwnerView.workflows[1].canStart, true, "the edited workflow can run as its new agent");
    assert.equal(outageOwnerView.cases.find(({ threadId }) => threadId === outageCase.supportCase.threadId).canManage, false);
    await write(outageTransitionPath, statusChange("assign", restartedOwner), 409);
    await json(outageBotPath, put(outageBotConfig, restartedOwner));
    const outageAssigned = await json(outageTransitionPath, statusChange("assign", restartedOwner));
    assert.equal(outageAssigned.supportCase.workflowLabel, "Report outage", "historical case labels survive workflow edits");
    const outageChat = await json("/api/chat?channelId=" + intakeRoom.id, { cookie: requesterCookie });
    const outagePosts = outageChat.messages.filter(({ id, threadId }) =>
      id === outageCase.supportCase.threadId || threadId === outageCase.supportCase.threadId);
    assert.deepEqual(outagePosts.map(({ author }) => author.id), [outageBot.id, outageBot.id]);
  });

  await t.test("workspace joins use the assigned agents' configured instructions", async () => {
    const cookie = restartedOwner;
    const announcementsPath = "/api/workspace/join-announcements";
    const { channel: welcome } = await json(channelsPath, post({ name: "welcome-joins", visibility: "workspace" }, cookie), 201);
    const welcomePath = `${channelsPath}/${welcome.id}`;
    await json(welcomePath, { method: "PATCH", cookie, body: { name: welcome.name, description: "", postingPolicy: "moderators" } });
    await write(`/api/chat/messages?channelId=${welcome.id}`,
      post({ body: "A regular member cannot post an announcement.", threadId: null, idempotencyKey: randomUUID() }, requester.cookie), 403);
    const changeDestination = (channelId, who = cookie, expected = 204) =>
      write(announcementsPath, { method: "PATCH", body: { channelId }, cookie: who }, expected);
    const joining = async () => (await json("/api/workspace/joining", { cookie })).joinAnnouncements;
    const welcomeMessages = async (viewer = cookie) => (await json(`/api/chat?channelId=${welcome.id}`, { cookie: viewer })).messages;
    const original = await joining();
    assert.equal(original.channelId, null);
    assert.ok(original.channels.some(({ id }) => id === welcome.id));
    assert.ok(!original.channels.some(({ id }) => id === channel.id));
    await changeDestination(welcome.id, requester.cookie, 403);
    await changeDestination(channel.id, cookie, 422);

    const welcomeConfig = {
      name: "greeter", instructions: "Greet new members.", channelIds: [welcome.id], enabled: true, provider, web: false, connectors: [],
    };
    const createAgent = (input) => json(settingsPath, post({ ...welcomeConfig, ...input }, cookie), 201);
    const listenFor = (channelId, ...events) => [{ channelId, events }];
    const listenToJoins = listenFor(welcome.id, "member_join");
    const joinReaction = { instructions: memberJoinFixtures.react, listenSubscriptions: listenToJoins };
    const { agent: greeter } = await createAgent({ ...joinReaction, web: true });
    const { agent: replier } = await createAgent({
      name: "join-replier", instructions: memberJoinFixtures.both, listenSubscriptions: listenToJoins,
    });
    const { agent: silent } = await createAgent({
      name: "join-silent", instructions: memberJoinFixtures.silent, listenSubscriptions: listenToJoins,
    });
    await createAgent({ name: "thread-only", listenSubscriptions: listenFor(welcome.id, "thread_reply") });
    await createAgent({ ...joinReaction, name: "disabled-greeter", enabled: false });
    await createAgent({
      ...joinReaction, name: "greeter-elsewhere", channelIds: [defaultChannelId], listenSubscriptions: listenFor(defaultChannelId, "member_join"),
    });

    async function waitForJoinRuns(triggerId, expected) {
      let runs;
      for (let attempt = 0; attempt < 80; attempt++) {
        const { rows } = await pool.query(
          "select agent_id, status from built_in_agent_runs where trigger_message_id = $1 order by agent_id", [triggerId],
        );
        runs = new Map(rows.map(({ agent_id, status }) => [agent_id, status]));
        if (rows.every(({ status }) => !["queued", "running"].includes(status)) && rows.length === expected.size) break;
        await wait(100);
      }
      assert.deepEqual(runs, expected, logs());
    }

    await changeDestination(welcome.id, administrator);
    assert.equal((await joining()).channelId, welcome.id);
    await acceptInvite("Welcomed", cookie);
    const root = (await welcomeMessages(requester.cookie)).find(({ threadId }) => threadId === null);
    assert.equal(root?.body, "Welcomed joined the workspace.");
    assert.equal(root.author.kind, "system");
    await waitForJoinRuns(root.id, new Map([[greeter.id, "succeeded"], [replier.id, "succeeded"], [silent.id, "skipped"]]));
    const messages = await welcomeMessages(requester.cookie);
    assert.deepEqual(messages.filter(({ threadId }) => threadId === root.id).map(({ body, author }) => [body, author.id]),
      [[memberJoinFixtures.reply, replier.id]]);
    const { reactions } = messages.find(({ id }) => id === root.id);
    assert.deepEqual(new Map(reactions.map(({ emoji, ...state }) => [emoji, state])), new Map([
      ["🎉", { count: 1, reacted: false }], ["🙌🏽", { count: 1, reacted: false }],
    ]));
    const reactionPath = `${welcomePath}/messages/${root.id}/reactions`;
    const roster = (await json(reactionPath, { cookie })).reactions;
    assert.deepEqual(roster.find(({ emoji }) => emoji === "🎉")?.people, [{ id: greeter.id, name: greeter.name, kind: "agent" }]);
    assert.deepEqual(roster.find(({ emoji }) => emoji === "🙌🏽")?.people, [{ id: replier.id, name: replier.name, kind: "agent" }]);
    const reactAsMember = async (reacted) => (await json(reactionPath, post({ emoji: "🎉", reacted }, requester.cookie)))
      .reactions.find(({ emoji }) => emoji === "🎉");
    assert.deepEqual(await reactAsMember(true), { emoji: "🎉", count: 2, reacted: true });
    assert.deepEqual(await reactAsMember(false), { emoji: "🎉", count: 1, reacted: false });

    for (const agent of [replier, silent]) {
      await json(`${settingsPath}/${agent.id}`, put({
        ...welcomeConfig, name: agent.name, instructions: agent.instructions, listenSubscriptions: [],
      }, cookie));
    }
    await acceptInvite("Holdwelcome", cookie);
    const held = (await welcomeMessages()).find(({ body }) => body === "Holdwelcome joined the workspace.");
    assert.ok(held);
    await app.waitForSteeringRequest("member-join-revoke");
    try {
      await changeDestination(null);
      await changeDestination(welcome.id);
    } finally {
      await app.releaseSteeringRequest("member-join-revoke");
    }
    await waitForJoinRuns(held.id, new Map([[greeter.id, "cancelled"]]));
    assert.ok((await welcomeMessages()).every(({ id, threadId, reactions }) => threadId !== held.id && (id !== held.id || !reactions?.length)));

    await changeDestination(null);
    assert.equal((await joining()).channelId, null);
    await acceptInvite("Unannounced", cookie);
    assert.equal((await welcomeMessages()).filter(({ threadId }) => threadId === null).length, 2);

    await changeDestination(welcome.id);
    await updateCommunitySettings({ communityMode: true });
    try {
      await acceptInvite("Silentwelcome", cookie);
      const silentJoin = (await welcomeMessages()).find(({ body }) => body === "Silentwelcome joined the workspace.");
      assert.ok(silentJoin);
      await waitForJoinRuns(silentJoin.id, new Map());

      await updateCommunitySettings({ communityChannelAgentsEnabled: true });
      await json(`${settingsPath}/${replier.id}`, put({
        ...welcomeConfig, name: replier.name, instructions: replier.instructions, listenSubscriptions: listenToJoins,
      }, cookie));
      await acceptInvite("Communitywelcome", cookie);
      const communityJoin = (await welcomeMessages()).find(({ body }) => body === "Communitywelcome joined the workspace.");
      assert.ok(communityJoin);
      await waitForJoinRuns(communityJoin.id, new Map([[greeter.id, "succeeded"], [replier.id, "succeeded"]]));
      const communityMessages = await welcomeMessages();
      assert.deepEqual(communityMessages.filter(({ threadId }) => threadId === communityJoin.id).map(({ body, author }) => [body, author.id]),
        [[memberJoinFixtures.reply, replier.id]]);
    } finally {
      await updateCommunitySettings({ communityMode: false, communityChannelAgentsEnabled: false });
    }
    await json(`${welcomePath}/archive`, { method: "PATCH", cookie, body: { archived: true } });
    await changeDestination(welcome.id, cookie, 422);
    await acceptInvite("Afterarchive", cookie);
    assert.equal((await welcomeMessages()).filter(({ threadId }) => threadId === null).length, 4);
    await changeDestination(null);
  });

  await t.test("scheduled trace attempts survive a worker crash and restart without publishing twice", async () => {
    const report = scheduledChannelFixture.restart;
    const { room, agent, due, config, path } = await createScheduledTraceFixture("restart-digests", report, restartedOwner);
    await app.waitForSteeringRequest("channel-digest-restart");
    const before = await waitForScheduledRun(path, restartedOwner, ({ status }) => status === "running");
    await app.close("SIGKILL");
    // Let the new worker reclaim the occurrence without waiting for the real lease to expire.
    const leaseExpired = new Date();
    assert.equal((await pool.query("update channel_agent_schedules set claim_until = $1 where claim_id = $2",
      [leaseExpired, before.id])).rowCount, 1);
    assert.equal((await pool.query("update channel_agent_schedule_runs set lease_until = $1 where id = $2",
      [leaseExpired, before.id])).rowCount, 1);
    app = await launch(undefined);
    const ownerAfterRestart = await signIn("owner@example.test");
    try {
      try {
        await app.waitForSteeringRequest("channel-digest-restart");
        const interrupted = await waitForScheduledRun(path, ownerAfterRestart, ({ id, status }) => id === before.id && status === "interrupted");
        assert.equal(interrupted.scheduledFor, due.toISOString());
        assert.equal(interrupted.error.code, "interrupted");
        assert.equal(interrupted.messageId ?? undefined, undefined);
        const retry = await waitForScheduledRun(path, ownerAfterRestart, ({ id, status }) => id !== before.id && status === "running");
        assert.equal(retry.scheduledFor, interrupted.scheduledFor);
      } finally {
        await app.releaseSteeringRequest("channel-digest-restart");
      }
      const succeeded = await waitForScheduledRun(path, ownerAfterRestart, ({ status }) => status === "succeeded");
      assert.notEqual(succeeded.id, before.id);
      assert.equal((await json(path, { cookie: ownerAfterRestart })).runs.length, 2);
      const { messages } = await json(`/api/chat?channelId=${room.id}`, { cookie: ownerAfterRestart });
      assert.deepEqual(messages.filter(({ author }) => author.kind === "agent").map(({ id, threadId, body }) => [id, threadId, body]),
        [[succeeded.messageId, null, report.digest]]);
      const originalTrace = await json(`${path}/${before.id}`, { cookie: ownerAfterRestart });
      assert.equal(originalTrace.run.status, "interrupted");
      assert.ok(originalTrace.events.some(({ type }) => type === "tool_finished"));
      assertSafeScheduledTrace(originalTrace);
    } finally {
      await json(`${settingsPath}/${agent.id}`, put({ ...config, enabled: false, schedules: [] }, ownerAfterRestart));
    }
  });
});
