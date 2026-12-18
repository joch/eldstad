import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const invitePath = "/api/workspace/invites";
const availabilityPath = "/api/workspace/invite-email";
const relayPath = "/api/workspace/native-push-relay";
const smtpDatabase = process.env.ELDSTAD_INVITE_EMAIL_TEST_SMTP_DATABASE_URL;
const dashDatabase = process.env.ELDSTAD_INVITE_EMAIL_TEST_DASH_DATABASE_URL;
const smtpUrl = process.env.ELDSTAD_INVITE_EMAIL_TEST_SMTP_URL;
const inboxUrl = process.env.ELDSTAD_INVITE_EMAIL_TEST_INBOX_URL;
const owner = { email: "owner@example.test", name: "Owner", password: randomBytes(24).toString("hex") };
const admin = { email: "admin@example.test", name: "Admin", password: randomBytes(24).toString("hex") };

function loopback(value, protocol) {
  const url = new URL(value);
  assert.match(url.protocol, protocol);
  assert.equal(url.hostname, "127.0.0.1", "Only disposable loopback test fixtures are supported");
  assert.ok(url.port);
  return url;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function startWorkspace(t, database, config, previous) {
  const probe = createSocket();
  const port = previous?.port ?? await listen(probe);
  if (probe.listening) await new Promise((resolve) => probe.close(resolve));
  const secret = previous?.secret ?? randomBytes(32).toString("hex");
  const origin = `http://127.0.0.1:${port}`;
  const uploads = await mkdtemp(joinPath(tmpdir(), "eldstad-invitation-email-test-"));
  const setupToken = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, [app], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: loopback(database, /^postgres(?:ql)?:$/).href, BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: secret, ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads, ...config },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (data) => { logs = (logs + data).slice(-12_000); });
  child.stderr.on("data", (data) => { logs = (logs + data).slice(-12_000); });
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    await rm(uploads, { recursive: true, force: true });
  });

  async function request(path, { method = "GET", body, cookie } = {}, expected = 200) {
    const response = await fetch(`${origin}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(12_000),
      headers: { Origin: origin, ...(cookie && { Cookie: cookie }), ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }) });
    assert.equal(response.status, expected, `${method} ${path}`);
    return response;
  }
  const json = async (...args) => (await request(...args)).json();
  const post = (body, cookie) => ({ method: "POST", body, cookie });
  const invite = (email, cookie, sendEmail, expected = 201) =>
    json(invitePath, post({ email, ...(sendEmail !== undefined && { sendEmail }) }, cookie), expected);
  async function signIn({ email, password }) {
    const response = await request("/api/auth/sign-in/email", post({ email, password }));
    return response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  }
  async function join(account, invitation, expected = 201) {
    const url = new URL(invitation.url);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/join");
    assert.equal(url.search, "");
    const token = url.hash.slice(1);
    assert.match(token, /^eld_inv_[A-Za-z0-9_-]{43}$/);
    await request("/api/workspace/join", post({ token, ...account }), expected);
  }
  let healthy = false;
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt += 1) {
    const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    await response?.body.cancel();
    if (response?.ok) { healthy = true; break; }
    await wait(100);
  }
  assert.ok(healthy, logs);
  if (!previous) {
    assert.equal((await json("/api/session")).setupRequired, true, "Use a fresh disposable workspace database");
    await request("/api/workspace/setup", post({ ...owner, workspaceName: "Test workshop", token: setupToken }), 201);
  }
  const ownerCookie = previous?.ownerCookie ?? await signIn(owner);
  async function restart(options) {
    await stop();
    return startWorkspace(t, database, options, { port, secret, ownerCookie });
  }
  return { request, json, invite, signIn, join, ownerCookie, restart, logs: () => logs };
}

async function startDashFixture(t) {
  let enrollment;
  const relay = { connected: false, allowed: false, outcome: 200, capabilityChecks: 0, deliveries: [], requests: [] };
  const server = createServer(async (request, response) => {
    relay.requests.push(request.method);
    const route = /^\/v1\/instances\/([a-f0-9-]+)(.*)$/.exec(request.url);
    const [, id, path] = route ?? [];
    const authorization = request.headers.authorization;
    const send = (payload, code = 200) => response.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    if (id && !enrollment && request.method === "PUT" && path === "") enrollment = { id, authorization };
    if (!enrollment || enrollment.id !== id || enrollment.authorization !== authorization) return send({}, 404);
    if (path === "") {
      await request.toArray();
      return send({ status: relay.connected ? "connected" : "pending" });
    }
    if (path === "/dashboard-claim") return send({ code: randomBytes(32).toString("base64url") });
    if (path === "/pairings") return send({ ticket: randomBytes(32).toString("base64url"),
      expiresAt: new Date(Date.now() + 300_000).toISOString() });
    if (path.startsWith("/registrations/") && path.endsWith("/activate")) return send({}, 204);
    if (path !== "/workspace-invitation-email") return send({}, 404);
    if (request.method === "GET") {
      relay.capabilityChecks++;
      return send({ available: relay.connected && relay.allowed });
    }
    relay.deliveries.push(JSON.parse(Buffer.concat(await request.toArray()).toString()));
    return send({ outcome: "sent" }, relay.outcome);
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { state: relay, origin: `http://127.0.0.1:${port}` };
}

async function connectDash(workspace, dash) {
  const { json, ownerCookie } = workspace;
  assert.deepEqual(await json(relayPath, { method: "POST", cookie: ownerCookie }), { status: "pending" });
  dash.state.connected = true;
  assert.deepEqual(await json(relayPath, { cookie: ownerCookie }), { status: "connected" });
}

test("workspace invitations prefer local SMTP and retain the link after SMTP failure or quota denial", {
  skip: !smtpDatabase && "Set ELDSTAD_INVITE_EMAIL_TEST_SMTP_* and ELDSTAD_INVITE_EMAIL_TEST_INBOX_URL.", timeout: 40_000,
}, async (t) => {
  const smtp = loopback(smtpUrl, /^smtp:$/);
  const inbox = loopback(inboxUrl, /^http:$/);
  let fail = false;
  const proxy = createSocket((client) => {
    if (fail) { client.end("554 Test SMTP delivery rejected\r\n"); return; }
    const upstream = connect(Number(smtp.port), smtp.hostname);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  const smtpPort = await listen(proxy);
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const dash = await startDashFixture(t);
  dash.state.allowed = true;
  const workspace = await startWorkspace(t, smtpDatabase, { ELDSTAD_PUSH_RELAY_URL: dash.origin,
    ELDSTAD_SMTP_URL: `smtp://127.0.0.1:${smtpPort}`, ELDSTAD_EMAIL_FROM: "invites@example.test" });
  await connectDash(workspace, dash);
  const { invite, json, join, ownerCookie, request } = workspace;
  assert.deepEqual(await json(availabilityPath, { cookie: ownerCookie }), { available: true });
  async function mailbox(path = "/api/v1/messages") {
    const response = await fetch(new URL(path, inbox), { redirect: "error", signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 200);
    return response.json();
  }
  assert.deepEqual((await mailbox()).messages, [], "Use a fresh disposable inbox");
  const linkOnly = await invite("link@example.test", ownerCookie);
  assert.deepEqual(Object.keys(linkOnly).sort(), ["invite", "url"]);
  assert.deepEqual((await mailbox()).messages, []);
  const sent = await invite("SMTP@example.test", ownerCookie, true);
  assert.equal(sent.emailDelivery, "sent");
  await invite(sent.invite.email, ownerCookie, true, 409);
  const { messages: [mail], total } = await mailbox();
  assert.equal(total, 1);
  assert.deepEqual(mail.To.map(({ Address }) => Address), [sent.invite.email]);
  assert.match(mail.Subject, /invited to join/);
  assert.ok((await mailbox(`/api/v1/message/${mail.ID}`)).Text.includes(sent.url));
  await join({ ...admin, email: sent.invite.email }, sent);
  await join({ ...admin, email: sent.invite.email }, sent, 404);

  fail = true;
  const failed = await invite("undelivered@example.test", ownerCookie, true);
  assert.equal(failed.emailDelivery, "failed");
  assert.match(workspace.logs(), /Could not send workspace invitation email/);
  assert.ok(!workspace.logs().includes(failed.url));
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = (await json("/api/workspace/members", { cookie: ownerCookie })).invites.find(({ email }) => email === failed.invite.email);
    await request(`${invitePath}/${existing.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
    assert.equal((await invite(failed.invite.email, ownerCookie, true)).emailDelivery, "failed");
  }
  const pending = (await json("/api/workspace/members", { cookie: ownerCookie })).invites.find(({ email }) => email === failed.invite.email);
  await request(`${invitePath}/${pending.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
  const limited = await invite(failed.invite.email, ownerCookie, true);
  assert.equal(limited.emailDelivery, "limited");
  await join({ ...admin, email: limited.invite.email }, limited);
  for (let attempt = 0; attempt < 16; attempt++) {
    assert.equal((await invite(`quota-${attempt}@example.test`, ownerCookie, true)).emailDelivery, "failed");
  }
  assert.equal((await invite("workspace-quota@example.test", ownerCookie, true)).emailDelivery, "limited");
  assert.equal(dash.state.capabilityChecks, 0, "Local SMTP never checks or falls back to Dash");
  assert.deepEqual(dash.state.deliveries, []);
  assert.equal((await mailbox()).total, 1);
});

test("workspace invitation delivery through Dash is admin-only and never posts data when disabled or disconnected", {
  skip: !dashDatabase && "Set ELDSTAD_INVITE_EMAIL_TEST_DASH_DATABASE_URL.", timeout: 30_000,
}, async (t) => {
  const dash = await startDashFixture(t);
  let smtpConnections = 0;
  const smtp = createSocket((client) => {
    smtpConnections++;
    client.end("554 Test SMTP delivery rejected\r\n");
  });
  const smtpPort = await listen(smtp);
  t.after(() => new Promise((resolve) => smtp.close(resolve)));
  // Keep the official origin in the workspace database across configuration changes.
  // Intercept fetch in the child before importing the server so no traffic reaches Dash.
  const redirect = `
    const original = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input);
      if (url.origin !== "https://dash.eldstad.cloud") throw new Error("Unexpected outbound request");
      return original(new URL(url.pathname + url.search, "${dash.origin}"), init);
    };
  `;
  const options = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(redirect)}`,
    ELDSTAD_WORKSPACE_INVITE_EMAIL_TRANSPORT: "dash",
    ELDSTAD_SMTP_URL: `smtp://127.0.0.1:${smtpPort}`, ELDSTAD_EMAIL_FROM: "invites@example.test" };
  const initial = await startWorkspace(t, dashDatabase, options);
  const auth = { cookie: initial.ownerCookie };
  const claim = { ...auth, method: "POST", body: {} };
  const nativePath = "/api/push/native?relay=1";
  assert.deepEqual(await initial.json(relayPath, auth), { status: "disconnected" });
  assert.equal((await initial.json(nativePath, auth)).available, false);
  assert.deepEqual(await initial.json(availabilityPath, auth), { available: false });
  assert.deepEqual(dash.state.requests, []);
  assert.match((await initial.json(`${relayPath}/claim`, claim)).url, /^https:\/\/dash\.eldstad\.cloud\/claim#/);
  assert.equal(dash.state.requests[0], "PUT");
  dash.state.connected = true;
  assert.deepEqual(await initial.json(relayPath, auth), { status: "connected" });
  const legacy = { ...options, ELDSTAD_PUSH_RELAY_URL: "https://dash.eldstad.cloud" };
  const disabled = await initial.restart({ ...legacy, ELDSTAD_DISABLE_DASH: "true" });
  const before = dash.state.requests.length;
  assert.deepEqual(await disabled.json(relayPath, auth), { status: "unavailable" });
  assert.equal((await disabled.json(nativePath, auth)).available, false);
  await disabled.request(`${relayPath}/claim`, claim, 503);
  await disabled.request(relayPath, { ...auth, method: "DELETE" }, 204);
  assert.equal(dash.state.requests.length, before);
  const configured = await disabled.restart(legacy);
  const { accountId } = await configured.json(nativePath, auth);
  const pair = { accountId, installationId: randomUUID() };
  const { ticket } = await configured.json("/api/push/native/relay/pair", { ...claim, body: pair });
  const activation = { ...claim, body: { ...pair, ticket, workspaceId: randomUUID(), registrationId: randomUUID() } };
  await configured.request("/api/push/native/relay/activate", activation, 204);
  const workspace = await configured.restart(options);
  // An idempotent retry checks the saved device binding without reactivating it at Dash.
  const calls = dash.state.requests.length;
  await workspace.request("/api/push/native/relay/activate", activation, 204);
  assert.equal(dash.state.requests.length, calls);
  assert.deepEqual(await workspace.json(relayPath, auth), { status: "connected" });
  assert.equal((await workspace.json(nativePath, auth)).transport, "relay");
  const { invite, json, join, ownerCookie, request, signIn } = workspace;
  const { passwordResetByEmail, emailSignup, openSignup } = await json("/api/session");
  assert.deepEqual({ passwordResetByEmail, emailSignup, openSignup },
    { passwordResetByEmail: true, emailSignup: true, openSignup: false });
  await request(availabilityPath, undefined, 401);
  assert.deepEqual(await json(availabilityPath, { cookie: ownerCookie }), { available: false });
  const denied = await invite("denied@example.test", ownerCookie, true);
  assert.equal(denied.emailDelivery, "unavailable");
  assert.deepEqual(dash.state.deliveries, []);
  const bootstrap = await invite(admin.email, ownerCookie);
  await join(admin, bootstrap);
  const adminCookie = await signIn(admin);
  const member = (await json("/api/workspace/members", { cookie: ownerCookie })).members.find(({ email }) => email === admin.email);
  await request(availabilityPath, { cookie: adminCookie }, 403);
  await invite("blocked@example.test", adminCookie, true, 403);
  await request(`/api/workspace/members/${member.id}/role`, { method: "PATCH", cookie: ownerCookie, body: { role: "admin" } });
  assert.deepEqual(await json(availabilityPath, { cookie: adminCookie }), { available: false });
  await request(relayPath, { method: "POST", cookie: adminCookie }, 403);
  dash.state.allowed = true;
  assert.deepEqual(await json(availabilityPath, { cookie: adminCookie }), { available: true });
  const sent = await invite("through-dash@example.test", adminCookie, true);
  assert.equal(sent.emailDelivery, "sent");
  assert.deepEqual(dash.state.deliveries, [{ inviteId: sent.invite.id, email: sent.invite.email,
    expiresAt: sent.invite.expiresAt, token: new URL(sent.url).hash.slice(1) }]);
  dash.state.outcome = 429;
  const limited = await invite("limited@example.test", adminCookie, true);
  assert.equal(limited.emailDelivery, "limited");
  await join({ ...admin, email: limited.invite.email }, limited);
  dash.state.allowed = false;
  assert.equal((await invite("revoked@example.test", adminCookie, true)).emailDelivery, "unavailable");
  dash.state.allowed = true;
  await request(relayPath, { method: "DELETE", cookie: ownerCookie }, 204);
  assert.equal((await invite("disconnected@example.test", adminCookie, true)).emailDelivery, "unavailable");
  assert.equal(dash.state.deliveries.length, 2);
  assert.equal(smtpConnections, 0, "The Dash override never falls back to local SMTP for invitations");

  await request("/api/workspace/password-reset/request", { method: "POST", body: { email: owner.email } }, 202);
  for (let attempt = 0; attempt < 30 && smtpConnections === 0; attempt++) await wait(100);
  assert.equal(smtpConnections, 1, "Password recovery still uses local SMTP with the Dash invitation override");
  assert.equal(dash.state.deliveries.length, 2);
});
