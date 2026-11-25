import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectorAnswer, connectorUrl, providerBaseUrl, publicPageAnswer, sampleAnswer } from "./built-in-agent-provider-fixture.mjs";

const databaseSetting = process.env.ELDSTAD_BUILT_IN_AGENT_TEST_DATABASE_URL;
const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
const server = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const fixture = fileURLToPath(new URL("./built-in-agent-provider-fixture.mjs", import.meta.url));
const secret = () => randomBytes(32).toString("base64url");
const settingsPath = "/api/workspace/built-in-agent";
const channelsPath = "/api/chat/channels";

async function startApp(t, database, setupToken, apiKey, connectorToken) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-built-in-agent-test-"));
  const app = spawn(process.execPath, ["--import", fixture, server], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(),
      ELDSTAD_DEMO: "false", ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads,
      ELDSTAD_AGENT_FIXTURE_SECRET: apiKey, ELDSTAD_AGENT_FIXTURE_CONNECTOR_TOKEN: connectorToken,
      OPPER_WEB_SEARCH_API_KEY: "fixture-web-search-key",
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  app.stdout.on("data", (chunk) => { logs = (logs + chunk).slice(-10_000); });
  app.stderr.on("data", (chunk) => { logs = (logs + chunk).slice(-10_000); });
  app.on("error", (error) => { logs += error.message; });
  t.after(async () => {
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill("SIGTERM");
      const timer = setTimeout(() => app.kill("SIGKILL"), 4_000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await rm(uploads, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (app.exitCode !== null || app.signalCode !== null || !app.pid) break;
    const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    await health?.body.cancel();
    if (health?.ok) return { origin, logs: () => logs };
    await wait(100);
  }
  assert.fail(`Disposable Eldstad server failed to start.\n${logs}`);
}

test("a member can invoke a private channel agent and recover or cancel a run", {
  skip: !databaseSetting && "Set ELDSTAD_BUILT_IN_AGENT_TEST_DATABASE_URL to a fresh disposable loopback PostgreSQL database.",
  timeout: 70_000,
}, async (t) => {
  const database = new URL(databaseSetting);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) && database.port);
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const existing = await pool.query("select tablename from pg_catalog.pg_tables where schemaname = current_schema() limit 1");
  assert.equal(existing.rowCount, 0, "The test migrates its own empty disposable database.");

  const password = secret();
  const setupToken = secret();
  const apiKey = secret();
  const connectorToken = secret();
  const { origin, logs } = await startApp(t, database, setupToken, apiKey, connectorToken);

  async function request(path, { method = "GET", cookie, body } = {}, expected = 200) {
    const target = new URL(path, origin);
    assert.equal(target.origin, origin);
    const response = await fetch(target, {
      method, redirect: "error", signal: AbortSignal.timeout(8_000),
      headers: {
        Origin: origin, ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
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
  const signIn = async (email) => {
    const response = await request("/api/auth/sign-in/email", post({ email, password }));
    await response.body.cancel();
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  };
  async function invite(name, cookie) {
    const email = `${name.toLowerCase()}@example.test`;
    const { url } = await json("/api/workspace/invites", post({ email }, cookie), 201);
    const token = new URL(url).hash.slice(1);
    await write("/api/workspace/join", post({ email, password, name, token }), 201);
    const member = await signIn(email);
    const { user } = await json("/api/session", { cookie: member });
    return { cookie: member, id: user.id };
  }

  await write("/api/workspace/setup", post({
    name: "Workspace owner", email: "owner@example.test", password, workspaceName: "Agent workflow", token: setupToken,
  }), 201);
  const owner = await signIn("owner@example.test");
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
  async function status(threadId, wanted, triggerMessageId = threadId, cookie = requester.cookie) {
    let last;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      last = (await getRuns(threadId, cookie)).find((run) => run.triggerMessageId === triggerMessageId);
      if (last?.status === wanted) return last;
      if (["succeeded", "failed", "cancelled"].includes(last?.status)) break;
      await wait(100);
    }
    assert.fail(`Expected the run to be ${wanted}, received ${JSON.stringify(last)}.\n${logs()}`);
  }

  await write(`${channelPath}/members/${requester.id}`, { method: "PUT", cookie: owner }, 204);
  await write(settingsPath, {}, 401);
  await write(settingsPath, { cookie: requester.cookie }, 403);
  assert.deepEqual((await json(settingsPath, { cookie: owner })).config, null);
  const provider = { kind: "openai", model: "fixture-model", baseUrl: providerBaseUrl, apiKey };
  const adminTest = `${settingsPath}/test`;
  await write(adminTest, post(provider, requester.cookie), 403);
  assert.deepEqual(await json(adminTest, post(provider, owner)), { ok: true });
  assert.deepEqual(await json(adminTest, post({ ...provider, kind: "opper" }, owner)), { ok: true });
  await write(adminTest, post({ ...provider, baseUrl: "https://127.0.0.1/v1" }, owner), 400);

  const setup = {
    name: "sales", instructions: "Help with sales questions.", channelId: channel.id, enabled: true, provider, web: false,
  };
  await write(settingsPath, put(setup, requester.cookie), 403);
  const configResult = await json(settingsPath, put(setup, owner));
  assert.equal(configResult.config.provider.hasApiKey, true);
  assert.ok(!JSON.stringify(configResult).includes(apiKey), "the configuration response keeps secrets on the server");
  assert.ok(!JSON.stringify(await json(settingsPath, { cookie: owner })).includes(apiKey));
  assert.ok(configResult.channels.some(({ id }) => id === channel.id));

  const agentId = configResult.config.id;
  assert.deepEqual((await choices(requester.cookie)).agents, [{ id: agentId, name: "sales" }]);
  assert.equal((await choices(requester.cookie, defaultChannelId)).agents?.length ?? 0, 0);
  await write(`${channelPath}/references`, { cookie: outsider.cookie }, 404);
  const draft = (body, threadId = null, reference = true) => ({
    body, threadId, idempotencyKey: randomUUID(),
    references: reference ? [{ kind: "agent", id: agentId, start: 0, end: "@sales".length }] : [],
  });
  const send = async (input) => (await json(messagePath, post(input, requester.cookie))).message;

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

  const recovery = await send(draft("@sales fixture retry", root.id));
  const failed = await status(root.id, "failed", recovery.id);
  assert.ok(failed.error && !failed.error.includes(apiKey));
  await write(action(root.id, failed.id, "retry"), post({}, owner), [403, 404]);
  await json(action(root.id, failed.id, "retry"), post({}, requester.cookie));
  const retried = await status(root.id, "succeeded", recovery.id);
  assert.equal(retried.id, failed.id);
  assert.equal((await getThread(root.id)).filter(({ id }) => id === retried.replyMessageId).length, 1);

  const hold = await send(draft("@sales fixture hold"));
  const running = await status(hold.id, "running");
  await json(action(hold.id, running.id, "cancel"), post({}, requester.cookie));
  assert.equal((await status(hold.id, "cancelled")).replyMessageId, null);
  assert.deepEqual(await getThread(hold.id), []);

  const paused = await send(draft("@sales fixture hold before disabling"));
  await status(paused.id, "running");
  const { apiKey: _apiKey, ...providerWithoutKey } = provider;
  const disabled = await json(settingsPath, put({ ...setup, enabled: false, provider: providerWithoutKey }, owner));
  assert.equal(disabled.config.provider.hasApiKey, true, "editing settings preserves a previously saved provider key");
  await status(paused.id, "cancelled");
  assert.equal((await choices(requester.cookie)).agents?.length ?? 0, 0);
  await write(messagePath, post(draft("@sales disabled"), requester.cookie), [400, 422]);
  assert.equal((await getThread(root.id)).filter(({ id }) => id === first.replyMessageId).length, 1,
    "disabling the agent preserves its existing replies");

  const connected = await json(settingsPath, put({
    ...setup, provider: { ...provider, kind: "opper" },
    connector: { url: connectorUrl, token: connectorToken, tools: ["customer_lookup"] },
  }, owner));
  assert.equal(connected.config.connector.hasToken, true);
  assert.ok(!JSON.stringify(connected).includes(connectorToken));
  const storedKeys = (await pool.query("select provider_key, connector_token from built_in_agent_settings")).rows[0];
  assert.ok(storedKeys.provider_key && storedKeys.provider_key !== apiKey);
  assert.ok(storedKeys.connector_token && storedKeys.connector_token !== connectorToken);
  const lookup = await send(draft("@sales fixture connector lookup"));
  const connectorRun = await status(lookup.id, "succeeded");
  assert.equal((await getThread(lookup.id)).find(({ id }) => id === connectorRun.replyMessageId)?.body, connectorAnswer);

  await json(settingsPath, put({ ...setup, web: true }, owner));
  const web = await send(draft("@sales fixture public source"));
  const webRun = await status(web.id, "succeeded");
  assert.equal((await getThread(web.id)).find(({ id }) => id === webRun.replyMessageId)?.body, publicPageAnswer);

  const revoked = await send(draft("@sales fixture hold before membership is revoked"));
  await status(revoked.id, "running");
  await write(`${channelPath}/members/${requester.id}`, { method: "DELETE", cookie: owner }, 204);
  await write(runPath(revoked.id), { cookie: requester.cookie }, 404);
  assert.equal((await status(revoked.id, "cancelled", revoked.id, owner)).replyMessageId, null);
});
