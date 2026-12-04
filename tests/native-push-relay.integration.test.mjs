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
  return async (path, { method = "GET", cookie, json, expected = 200 } = {}) => {
    const response = await fetch(origin + path, {
      method, redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { Origin: origin, ...(authorization && { Authorization: `Bearer ${authorization}` }),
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

test("a self-hosted workspace enrolls, relays an encrypted mention, and resolves a private notification tap", {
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
  const store = new PushRelayStore(relayPool, randomBytes(32));
  await store.initialize();
  const deliveries = [];
  const operatorKey = randomBytes(32);
  const relay = createPushRelayService(store, async (token, payload) => {
    deliveries.push({ token, payload });
    return "done";
  }, operatorKey);
  const relayOrigin = await relay.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => relay.close());
  const administrator = client(relayOrigin, operatorKey.toString("base64url"));
  const pairing = client(relayOrigin);
  const setupToken = randomBytes(32).toString("base64url");
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-relay-flow-"));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  const origin = await startWorkspace(t, relayOrigin, setupToken, uploads);
  const workspace = client(origin);
  const password = randomBytes(32).toString("base64url");
  const ownerEmail = "owner@example.test";
  const recipientEmail = "recipient@example.test";

  async function signIn(email) {
    const { headers } = await workspace("/api/auth/sign-in/email", { method: "POST", json: { email, password } });
    const cookie = headers.getSetCookie().map((entry) => entry.split(";", 1)[0]).join("; ");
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
  await workspace(settings, { method: "POST", cookie: recipient, expected: 403 });
  assert.deepEqual((await workspace(settings, { method: "POST", cookie: owner })).data, { status: "pending" });
  const { data: { enrollments } } = await administrator("/v1/enrollments");
  assert.equal(enrollments.length, 1);
  const instanceId = enrollments[0].instanceId;
  await administrator(`/v1/instances/${instanceId}/approve`, { method: "POST" });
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

  await client(relayOrigin, revokeToken)(`/v1/registrations/${registrationId}`, { method: "DELETE", expected: 204 });
  await workspace(native + "/subscription", { method: "DELETE", cookie: recipient, json: { installationId: installation.installationId }, expected: 204 });
  assert.equal((await workspacePool.query("select count(*)::int as count from native_push_subscriptions")).rows[0].count, 0);
  await workspace(settings, { method: "DELETE", cookie: owner, expected: 204 });
  assert.deepEqual((await workspace(settings, { cookie: owner })).data, { status: "disconnected" });
  assert.equal((await workspace(native + "?relay=1", { cookie: recipient })).data.available, false);
});
