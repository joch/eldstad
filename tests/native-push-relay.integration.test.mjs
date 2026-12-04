import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const workspaceDatabase = process.env.ELDSTAD_RELAY_FLOW_WORKSPACE_DATABASE_URL;
const relayDatabase = process.env.ELDSTAD_RELAY_FLOW_RELAY_DATABASE_URL;
const requireServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
const { Pool } = requireServer("pg");
const workspacePath = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const settings = "/api/workspace/native-push-relay";
const native = "/api/push/native";

async function until(description, check) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await wait(100);
  }
  assert.fail(`Timed out waiting for ${description}.`);
}

async function availablePort() {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  return port;
}

function openDisposableDatabase(t, setting) {
  const url = new URL(setting);
  assert.match(url.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port && url.pathname.length > 1);
  const pool = new Pool({ connectionString: url.href });
  t.after(() => pool.end());
  return pool;
}

async function startWorkspace(t, relayOrigin, setupToken, uploads) {
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [workspacePath], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port), DATABASE_URL: workspaceDatabase,
      BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"), ELDSTAD_SETUP_TOKEN: setupToken,
      ELDSTAD_UPLOAD_DIR: uploads, ELDSTAD_PUSH_RELAY_URL: relayOrigin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  const append = (chunk) => { logs = (logs + chunk).slice(-6000); };
  server.stdout.on("data", append);
  server.stderr.on("data", append);
  t.after(async () => {
    if (!server.pid || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 4000);
    try { await exited; } finally { clearTimeout(timer); }
  });
  await until("workspace readiness", async () => {
    assert.ok(server.pid && server.exitCode === null && server.signalCode === null, logs);
    const response = await fetch(origin + "/healthz", { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    await response?.body?.cancel();
    return response?.ok;
  });
  return origin;
}

function client(origin, authorization) {
  return async (path, { method = "GET", cookie, json, originHeader = origin, expected = 200 } = {}) => {
    const response = await fetch(origin + path, {
      method, redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { Origin: originHeader, ...(authorization && { Authorization: `Bearer ${authorization}` }),
        ...(cookie && { Cookie: cookie }), ...(json !== undefined && { "Content-Type": "application/json" }) },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text}`);
    return { data: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
}

function readPreview(payload, privateKey, reference = payload.reference) {
  const peer = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x: payload.preview.ephemeralKey } });
  const shared = diffieHellman({ publicKey: peer, privateKey });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), "eldstad-notification-preview-v2", 32));
  const box = Buffer.from(payload.preview.box, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${payload.workspaceId}\n${reference}`));
  decipher.setAuthTag(box.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(box.subarray(12, -16)), decipher.final()]).toString("utf8"));
}

test("an operator approves and revokes a claimed workspace that relays an encrypted thread mention", {
  skip: (!workspaceDatabase || !relayDatabase) && "Set both ELDSTAD_RELAY_FLOW_*_DATABASE_URL values to fresh loopback databases.",
  timeout: 55_000,
}, async (t) => {
  const workspaceURL = new URL(workspaceDatabase);
  const relayURL = new URL(relayDatabase);
  assert.notEqual(workspaceURL.pathname, relayURL.pathname, "Use a separate relay database.");
  const workspacePool = openDisposableDatabase(t, workspaceDatabase);
  const relayPool = openDisposableDatabase(t, relayDatabase);
  for (const pool of [workspacePool, relayPool]) {
    const existing = await pool.query("select tablename from pg_catalog.pg_tables where schemaname = current_schema() limit 1");
    assert.equal(existing.rowCount, 0, "The relay test needs an empty disposable database.");
  }

  const { PushRelayStore } = await import("../apps/server/dist/push-relay-service-store.js");
  const { createPushRelayService } = await import("../apps/server/dist/push-relay-service.js");
  const { initializeHostedDashboard } = await import("../apps/server/dist/hosted-dashboard-auth.js");
  const store = new PushRelayStore(relayPool, randomBytes(32));
  await store.initialize();
  const relayPort = await availablePort();
  const dash = `http://127.0.0.1:${relayPort}`;
  const sessionSecret = randomBytes(32).toString("base64url");
  const operatorEmail = "operator@example.test";
  const operatorPassword = randomBytes(32).toString("base64url");
  const bootstrap = await initializeHostedDashboard(relayPool, dash, sessionSecret);
  const { user: operator } = await bootstrap.auth.api.signUpEmail({ body: {
    email: operatorEmail, password: operatorPassword, name: "Dash operator",
  } });
  const dashboard = await initializeHostedDashboard(relayPool, dash, sessionSecret, operator.id);
  const deliveries = [];
  const operatorKey = randomBytes(32);
  const relay = createPushRelayService(store, async (token, payload) => {
    deliveries.push({ token, payload });
    return "done";
  }, operatorKey, undefined, dashboard);
  let loseActivationResponse = false;
  relay.addHook("onSend", async (request, reply, payload) => {
    if (loseActivationResponse && request.url.endsWith("/activate") && reply.statusCode === 204) {
      loseActivationResponse = false;
      reply.code(503);
    }
    return payload;
  });
  const relayOrigin = await relay.listen({ host: "127.0.0.1", port: relayPort });
  t.after(() => relay.close());
  const page = await fetch(dash + "/claim");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Hosted services/);
  const administrator = client(relayOrigin, operatorKey.toString("base64url"));
  const pairing = client(relayOrigin);
  const dashPath = "/api/dash";
  const operatorPath = `${dashPath}/operator/instances`;
  const setupToken = randomBytes(32).toString("base64url");
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-relay-flow-"));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  const origin = await startWorkspace(t, relayOrigin, setupToken, uploads);
  const workspace = client(origin);
  const password = randomBytes(32).toString("base64url");
  const ownerEmail = "owner@example.test";
  const recipientEmail = "recipient@example.test";
  const dashPassword = randomBytes(32).toString("base64url");
  const cookieFrom = (headers) => headers.getSetCookie().map((entry) => entry.split(";", 1)[0]).join("; ");

  const operatorPage = await fetch(dash + "/operator");
  assert.equal(operatorPage.status, 200);
  assert.match(operatorPage.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await operatorPage.text(), /Hosted services/);
  await pairing(operatorPath, { expected: 401 });
  await administrator(operatorPath, { expected: 401 });
  const { headers: operatorHeaders } = await pairing(dashPath + "/signin", {
    method: "POST", json: { email: operatorEmail, password: operatorPassword }, expected: 204,
  });
  const dashOperator = cookieFrom(operatorHeaders);
  assert.ok(dashOperator);
  assert.deepEqual((await pairing(dashPath + "/session", { cookie: dashOperator })).data, {
    user: { email: operatorEmail, canOperate: true },
  });
  const operatorInstances = async () => (await pairing(operatorPath, { cookie: dashOperator })).data;
  const operatorAction = (instanceId, action, options = {}) => pairing(`${operatorPath}/${instanceId}/${action}`, {
    method: "POST", cookie: dashOperator, json: {}, expected: 204, ...options,
  });

  async function createDashboardAccount(email) {
    const { data: { inviteCode } } = await administrator("/v1/dashboard/invitations", { method: "POST", json: { email }, expected: 201 });
    const json = { email, password: dashPassword, inviteCode };
    await pairing(dashPath + "/signup", { method: "POST", originHeader: "https://elsewhere.test", json, expected: 403 });
    const signup = await pairing(dashPath + "/signup", { method: "POST", json, expected: 204 });
    const cookie = cookieFrom(signup.headers);
    assert.ok(cookie);
    assert.ok(signup.headers.getSetCookie().every((value) => /HttpOnly/i.test(value)));
    await pairing(dashPath + "/signup", { method: "POST", json, expected: 403 });
    return cookie;
  }

  async function signIn(email) {
    const { headers } = await workspace("/api/auth/sign-in/email", { method: "POST", json: { email, password } });
    const cookie = cookieFrom(headers);
    assert.ok(cookie);
    return cookie;
  }
  await workspace("/api/workspace/setup", {
    method: "POST", json: { email: ownerEmail, password, name: "Owner", workspaceName: "Relay fixture", token: setupToken }, expected: 201,
  });
  const owner = await signIn(ownerEmail);
  const { data: invitation } = await workspace("/api/workspace/invites", { method: "POST", cookie: owner,
    json: { email: recipientEmail }, expected: 201 });
  await workspace("/api/workspace/join", { method: "POST", expected: 201, json: {
    email: recipientEmail, password, name: "Recipient", token: new URL(invitation.url).hash.slice(1),
  } });
  const recipient = await signIn(recipientEmail);
  const { data: { user } } = await workspace("/api/session", { cookie: recipient });
  const { data: { defaultChannelId } } = await workspace("/api/chat/channels", { cookie: owner });
  assert.ok(defaultChannelId);
  assert.deepEqual((await workspace(settings, { cookie: owner })).data, { status: "disconnected" });
  await workspace(settings + "/claim", { method: "POST", cookie: recipient, json: {}, expected: 403 });
  await pairing("/v1/dashboard/invitations", { method: "POST", json: { email: ownerEmail }, expected: 401 });
  const { data: { url }, headers: claimHeaders } = await workspace(settings + "/claim", { method: "POST", cookie: owner, json: {} });
  assert.equal(claimHeaders.get("cache-control"), "no-store");
  const link = new URL(url);
  assert.equal(link.origin, relayOrigin);
  assert.equal(link.pathname + link.search, "/claim");
  const claim = { code: link.hash.slice(1) };
  assert.match(claim.code, /^[A-Za-z0-9_-]{43}$/);
  await pairing(dashPath + "/claim/preview", { method: "POST", json: claim, cookie: owner, expected: 401 });
  assert.deepEqual((await workspace(settings, { cookie: owner })).data, { status: "pending" });
  const { data: { enrollments } } = await administrator("/v1/enrollments");
  assert.equal(enrollments.length, 1);
  const instanceId = enrollments[0].instanceId;
  assert.deepEqual(await operatorInstances(), { instances: [], audit: [] });
  await operatorAction(instanceId, "approve", { expected: 404 });
  const dashOwner = await createDashboardAccount(ownerEmail);
  const otherDashOwner = await createDashboardAccount(recipientEmail);
  assert.deepEqual((await pairing(dashPath + "/session", { cookie: dashOwner })).data, { user: { email: ownerEmail } });
  assert.deepEqual((await pairing(dashPath + "/claim/preview", { method: "POST", cookie: dashOwner, json: claim })).data, { instanceId, origin });
  await pairing(dashPath + "/claim", { method: "POST", cookie: dashOwner, json: claim, expected: 204 });
  await pairing(dashPath + "/claim", { method: "POST", cookie: dashOwner, json: claim, expected: 204 });
  await pairing(dashPath + "/claim", { method: "POST", cookie: otherDashOwner, json: claim, expected: 404 });
  assert.deepEqual((await pairing(dashPath + "/instances", { cookie: otherDashOwner })).data, { instances: [] });
  const dashInstances = async () => (await pairing(dashPath + "/instances", { cookie: dashOwner })).data.instances;
  const [pendingInstance] = await dashInstances();
  const { limitPerMinute, ...instanceSummary } = pendingInstance;
  assert.deepEqual(instanceSummary, { instanceId, origin, status: "pending", usedThisMinute: 0 });
  assert.ok(Number.isInteger(limitPerMinute) && limitPerMinute > 0);
  await pairing(operatorPath, { cookie: dashOwner, expected: 403 });
  await operatorAction(instanceId, "approve", { cookie: dashOwner, expected: 403 });
  await operatorAction(instanceId, "approve", { cookie: undefined, expected: 401 });
  await operatorAction(instanceId, "approve", { originHeader: "https://elsewhere.test", expected: 403 });
  const { instances: [request], audit: pendingAudit } = await operatorInstances();
  assert.deepEqual(pendingAudit, []);
  const { claimedAt, ...requestedInstance } = request;
  assert.ok(Number.isFinite(Date.parse(claimedAt)));
  assert.deepEqual(requestedInstance, { instanceId, origin, status: "pending", ownerEmail });
  await Promise.all([operatorAction(instanceId, "approve"), operatorAction(instanceId, "approve")]);
  const approved = await operatorInstances();
  assert.deepEqual(approved.instances, [{ ...request, status: "connected" }]);
  assert.equal(approved.audit.length, 1);
  const { id: approvalId, occurredAt: approvedAt, ...approval } = approved.audit[0];
  assert.ok(typeof approvalId === "string" && approvalId.length > 0 && Number.isFinite(Date.parse(approvedAt)));
  assert.deepEqual(approval, { action: "approve", origin, actorEmail: operatorEmail });
  assert.equal((await dashInstances())[0].status, "connected");
  assert.deepEqual((await workspace(settings, { cookie: owner })).data, { status: "connected" });
  assert.equal((await workspace(native, { cookie: recipient })).data.available, false);
  assert.equal((await workspace(native + "?relay=1", { cookie: recipient })).data.transport, "relay");

  const canceledInstallation = { accountId: user.id, installationId: randomUUID() };
  const { data: { ticket: canceledTicket } } = await workspace(native + "/relay/pair", {
    method: "POST", cookie: recipient, json: canceledInstallation,
  });
  const canceledDevice = { workspaceId: randomUUID(), token: randomBytes(32).toString("hex") };
  const { data: canceledReceipt } = await pairing("/v1/pairings/redeem", {
    method: "POST", json: { ...canceledDevice, ticket: canceledTicket },
  });
  await workspace(native + "/subscription", { method: "DELETE", cookie: recipient,
    json: { installationId: canceledInstallation.installationId }, expected: 204 });
  await workspace(native + "/relay/activate", { method: "POST", cookie: recipient, expected: 409, json: {
    ...canceledInstallation, ticket: canceledTicket, registrationId: canceledReceipt.registrationId, workspaceId: canceledDevice.workspaceId,
  } });
  assert.equal((await workspacePool.query("select count(*)::int as count from native_push_subscriptions")).rows[0].count, 0);

  const installation = { accountId: user.id, installationId: randomUUID() };
  const { data: { ticket } } = await workspace(native + "/relay/pair", { method: "POST", cookie: recipient, json: installation });
  const device = { workspaceId: randomUUID(), token: randomBytes(32).toString("hex") };
  const { data: { registrationId, revokeToken } } = await pairing("/v1/pairings/redeem", { method: "POST", json: { ...device, ticket } });
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const binding = { ...installation, ticket, registrationId, workspaceId: device.workspaceId, previewKey: publicKey.export({ format: "jwk" }).x };
  await workspace(native + "/relay/activate", { method: "POST", cookie: recipient, json: binding, expected: 204 });
  const localRegistration = await workspacePool.query(
    "select token, relay_registration_id from native_push_subscriptions where installation_id = $1", [installation.installationId],
  );
  assert.deepEqual(localRegistration.rows, [{ token: null, relay_registration_id: registrationId }]);

  const { data: renewal } = await workspace(native + "/relay/pair", { method: "POST", cookie: recipient, json: installation });
  const { data: interrupted } = await pairing("/v1/pairings/redeem", {
    method: "POST", json: { ...device, ticket: renewal.ticket },
  });
  loseActivationResponse = true;
  await workspace(native + "/relay/activate", { method: "POST", cookie: recipient, expected: 503, json: {
    ...binding, ticket: renewal.ticket, registrationId: interrupted.registrationId,
  } });
  assert.equal(loseActivationResponse, false);
  await client(relayOrigin, interrupted.revokeToken)(`/v1/registrations/${interrupted.registrationId}`, {
    method: "DELETE", expected: 204,
  });

  const alertText = "This excerpt stays encrypted across the relay.";
  const messages = `/api/chat/messages?channelId=${defaultChannelId}`;
  const { data: { message: root } } = await workspace(messages, {
    method: "POST", cookie: owner, json: { idempotencyKey: randomUUID(), threadId: null, body: "Thread for the relay fixture" },
  });
  const { data: { message } } = await workspace(messages, {
    method: "POST", cookie: owner, json: { idempotencyKey: randomUUID(), threadId: root.id, body: `@Recipient ${alertText}`,
      references: [{ kind: "user", id: user.id, start: 0, end: 10 }] },
  });
  assert.equal(message.threadId, root.id);
  const delivery = await until("simulated APNs delivery", () => deliveries[0]);
  assert.equal(delivery.token, device.token);
  const payload = JSON.parse(delivery.payload);
  assert.equal(payload.workspaceId, device.workspaceId);
  assert.equal(payload.aps["mutable-content"], 1);
  assert.ok(payload.preview);
  assert.equal(Object.keys(payload).sort().join(","), "aps,preview,reference,workspaceId");
  assert.ok(!delivery.payload.includes(alertText));
  assert.ok(!delivery.payload.includes(message.id));
  assert.match(readPreview(payload, privateKey).body, /This excerpt stays encrypted/);
  assert.throws(() => readPreview(payload, privateKey, randomUUID()));
  const destination = native + "/relay/destination/" + payload.reference;
  await workspace(destination, { expected: 401 });
  await workspace(destination, { cookie: owner, expected: 404 });
  assert.deepEqual((await workspace(destination, { cookie: recipient })).data, { path: `/messages/${message.id}` });

  await operatorAction(instanceId, "revoke", { cookie: dashOwner, expected: 403 });
  await Promise.all([operatorAction(instanceId, "revoke"), operatorAction(instanceId, "revoke")]);
  await operatorAction(instanceId, "approve", { expected: 409 });
  const revoked = await operatorInstances();
  assert.deepEqual(revoked.instances, []);
  assert.equal(revoked.audit.length, 2);
  assert.deepEqual(revoked.audit.find(({ action }) => action === "approve"), approved.audit[0]);
  const { id: revocationId, occurredAt: revokedAt, ...revocation } = revoked.audit.find(({ action }) => action === "revoke");
  assert.ok(typeof revocationId === "string" && revocationId.length > 0 && Number.isFinite(Date.parse(revokedAt)));
  assert.notEqual(revocationId, approvalId);
  assert.deepEqual(revocation, { action: "revoke", origin, actorEmail: operatorEmail });
  const relayRegistrations = await relayPool.query("select id from eldstad_push_relay.registrations where instance_id = $1", [instanceId]);
  assert.equal(relayRegistrations.rowCount, 0);
  await client(relayOrigin, revokeToken)(`/v1/registrations/${registrationId}`, { method: "DELETE", expected: 204 });
  await workspace(native + "/subscription", { method: "DELETE", cookie: recipient, json: { installationId: installation.installationId }, expected: 204 });
  assert.equal((await workspacePool.query("select count(*)::int as count from native_push_subscriptions")).rows[0].count, 0);
  const dashDisconnect = `${dashPath}/instances/${instanceId}/disconnect`;
  await pairing(dashDisconnect, { method: "POST", cookie: otherDashOwner, json: {}, expected: 404 });
  await pairing(dashDisconnect, { method: "POST", cookie: dashOwner, originHeader: "https://elsewhere.test", json: {}, expected: 403 });
  await pairing(dashDisconnect, { method: "POST", cookie: dashOwner, json: {}, expected: 204 });
  assert.equal((await dashInstances())[0].status, "disconnected");
  const { data: { url: reconnectUrl } } = await workspace(settings + "/claim", { method: "POST", cookie: owner, json: {} });
  const { data: reconnect } = await pairing(dashPath + "/claim/preview", {
    method: "POST", cookie: dashOwner, json: { code: new URL(reconnectUrl).hash.slice(1) },
  });
  assert.notEqual(reconnect.instanceId, instanceId);
  assert.equal(reconnect.origin, origin);
  assert.deepEqual((await workspace(settings, { cookie: owner })).data, { status: "pending" });
  assert.equal((await workspace(native + "?relay=1", { cookie: recipient })).data.available, false);
  await pairing(dashPath + "/signout", { method: "POST", cookie: dashOwner, json: {}, expected: 204 });
  await pairing(dashPath + "/instances", { cookie: dashOwner, expected: 401 });
  const { headers: signinHeaders } = await pairing(dashPath + "/signin", {
    method: "POST", json: { email: ownerEmail, password: dashPassword }, expected: 204,
  });
  assert.equal((await pairing(dashPath + "/instances", { cookie: cookieFrom(signinHeaders) })).data.instances[0].instanceId, instanceId);
});
