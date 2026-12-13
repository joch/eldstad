import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createApnsServer } from "node:http2";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const databaseSetting = process.env.ELDSTAD_NATIVE_PUSH_TEST_DATABASE_URL;
const requireServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
const { Pool } = requireServer("pg");
const appPath = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const preloader = fileURLToPath(new URL("./native-push-apns-fixture.mjs", import.meta.url));
const nativePath = "/api/push/native";
const subscriptionPath = `${nativePath}/subscription`;
const readStatePath = `${nativePath}/read-state`;
const readState = (...references) => `${readStatePath}?${new URLSearchParams(references.map((reference) => ["reference", reference]))}`;
const teamId = "TEAMABC123";
const keyId = "KEYABC1234";

async function waitFor(description, check) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(50);
  }
  assert.fail(`Timed out waiting for ${description}.`);
}

async function startApns(t) {
  const received = [];
  const sessions = new Set();
  let holdNextResponse = false;
  let respondToHeldRequest;
  const server = createApnsServer();
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { body += chunk; });
    stream.on("end", () => {
      received.push({ headers, body });
      const respond = () => {
        if (stream.destroyed) return;
        stream.respond({ ":status": 200 });
        stream.end();
      };
      if (holdNextResponse) {
        holdNextResponse = false;
        respondToHeldRequest = respond;
      } else {
        respond();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const session of sessions) session.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    received,
    holdNext() { holdNextResponse = true; },
    release() {
      respondToHeldRequest?.();
      respondToHeldRequest = undefined;
    },
  };
}

async function startApp(t, database, uploads, authSecret, apns, keyFile) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", preloader, appPath], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: authSecret,
      ELDSTAD_DEMO: "true", ELDSTAD_UPLOAD_DIR: uploads,
      ELDSTAD_NATIVE_PUSH_FIXTURE_URL: apns.origin,
      ...(keyFile && { ELDSTAD_APNS_TEAM_ID: teamId, ELDSTAD_APNS_KEY_ID: keyId, ELDSTAD_APNS_KEY_FILE: keyFile }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  const append = (chunk) => { logs = (logs + chunk).slice(-10_000); };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("error", append);
  async function close() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 4_000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  t.after(close);
  await waitFor("Eldstad readiness", async () => {
    assert.ok(child.pid && child.exitCode === null && child.signalCode === null, logs);
    const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    await health?.body?.cancel();
    return health?.ok;
  });
  return { origin, close, logs: () => logs };
}

test("native mention push flows from an authorized installation to APNs", {
  skip: !databaseSetting && "Set ELDSTAD_NATIVE_PUSH_TEST_DATABASE_URL to a fresh disposable loopback PostgreSQL database.",
  timeout: 60_000,
}, async (t) => {
  const database = new URL(databaseSetting);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) && database.port);
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const existing = await pool.query("select tablename from pg_catalog.pg_tables where schemaname = current_schema() limit 1");
  assert.equal(existing.rowCount, 0, "The test migrates its own empty disposable database.");

  const uploads = await mkdtemp(join(tmpdir(), "eldstad-native-push-test-"));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyFile = join(uploads, "fixture.p8");
  await writeFile(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const apns = await startApns(t);
  const authSecret = randomBytes(32).toString("base64url");
  let app = await startApp(t, database, uploads, authSecret, apns, keyFile);

  async function request(path, { method = "GET", cookie, body, origin = app.origin } = {}, expected = 200) {
    const response = await fetch(new URL(path, app.origin), {
      method, redirect: "error", signal: AbortSignal.timeout(4_000),
      headers: {
        Origin: origin, ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status !== expected) {
      assert.fail(`${method} ${path} returned ${response.status}, wanted ${expected}.\n${await response.text()}\n${app.logs()}`);
    }
    return response;
  }
  const json = async (path, options) => (await request(path, options)).json();
  const write = async (path, options, status) => (await request(path, options, status)).body?.cancel();
  const post = (body, cookie) => ({ method: "POST", body, cookie });
  const put = (body, cookie) => ({ method: "PUT", body, cookie });
  const remove = (installationId, cookie) => ({ method: "DELETE", body: { installationId }, cookie });
  async function signIn(name) {
    const response = await request("/api/auth/sign-in/email", post({
      email: `${name}@example.test`, password: "eldstad-demo-password",
    }));
    await response.body?.cancel();
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  }
  const nativeJobs = async (messageId) => (await pool.query(
    "select id, subscription_id from mention_push_jobs where message_id = $1 and native_subscription_id is not null",
    [messageId],
  )).rows;
  const subscription = async (installationId) => (await pool.query(
    "select id, binding_id, user_id, token from native_push_subscriptions where installation_id = $1", [installationId],
  )).rows[0];

  const anonymousDevice = { installationId: randomUUID(), token: randomBytes(32).toString("hex"), accountId: randomUUID() };
  await write(nativePath, {}, 401);
  await write(readState(randomUUID()), {}, 401);
  await write(subscriptionPath, put(anonymousDevice), 401);
  await write(subscriptionPath, remove(anonymousDevice.installationId), 401);
  const johnnyCookie = await signIn("johnny");
  const noraCookie = await signIn("nora");
  const secondNoraCookie = await signIn("nora");
  const { user: johnny } = await json("/api/session", { cookie: johnnyCookie });
  const { user: nora } = await json("/api/session", { cookie: noraCookie });
  await write(readStatePath, { cookie: noraCookie }, 400);
  await write(readState("invalid"), { cookie: noraCookie }, 400);
  await write(readState(...Array.from({ length: 41 }, () => randomUUID())), { cookie: noraCookie }, 400);
  const device = { ...anonymousDevice, accountId: nora.id };
  const { defaultChannelId: channelId } = await json("/api/chat/channels", { cookie: johnnyCookie });
  assert.ok(channelId);
  assert.deepEqual(await json(nativePath, { cookie: noraCookie }), { available: true, accountId: nora.id, previews: true });
  assert.equal((await json("/api/push/config", { cookie: noraCookie })).publicKey, null);
  await write("/api/push/subscriptions", post({
    endpoint: "https://fcm.googleapis.com/fcm/send/fixture",
    keys: { p256dh: "A".repeat(87), auth: "A".repeat(22) },
  }, noraCookie), 503);

  await write(subscriptionPath, put({ ...device, token: "xyz" }, noraCookie), 400);
  await write(subscriptionPath, { ...put(device, noraCookie), origin: "https://example.test" }, 403);
  await write(subscriptionPath, put({ ...device, accountId: johnny.id }, noraCookie), 409);
  assert.equal(await subscription(device.installationId), undefined);
  await write(subscriptionPath, put({ ...device, token: device.token.toUpperCase() }, noraCookie), 204);
  const enrolled = await subscription(device.installationId);
  assert.equal(enrolled?.user_id, nora.id);
  assert.equal(enrolled.token, device.token);
  await write(subscriptionPath, put(device, noraCookie), 204);
  await write(subscriptionPath, put({ ...device, accountId: johnny.id }, johnnyCookie), 409);
  await write(subscriptionPath, put({ ...device, installationId: randomUUID(), accountId: johnny.id }, johnnyCookie), 409);
  await write(subscriptionPath, remove(device.installationId, johnnyCookie), 204);
  assert.deepEqual(await subscription(device.installationId), enrolled);
  await write(subscriptionPath, remove(device.installationId, secondNoraCookie), 204);
  assert.equal(await subscription(device.installationId), undefined, "The same installation can opt out after session renewal.");
  await write(subscriptionPath, put(device, noraCookie), 204);

  const send = async (body, references = [], idempotencyKey = randomUUID()) => (await json(
    `/api/chat/messages?channelId=${channelId}`, post({ idempotencyKey, threadId: null, body, references }, johnnyCookie),
  )).message;
  const mention = (body, idempotencyKey) => send(
    `@Nora ${body}`, [{ kind: "user", id: nora.id, start: 0, end: 5 }], idempotencyKey,
  );
  const notifications = `/api/chat/channels/${channelId}/notifications`;
  const setMode = (mode) => write(notifications, { ...post({ mode }, noraCookie), method: "PATCH" }, 200);
  const plain = await send("Native push fixture without a mention");
  await setMode("muted");
  const muted = await mention("muted");
  await setMode("default");
  assert.deepEqual(await nativeJobs(plain.id), []);
  assert.deepEqual(await nativeJobs(muted.id), []);

  const firstKey = randomUUID();
  apns.holdNext();
  const first = await mention("private fixture text", firstKey);
  try {
    const firstRequest = await waitFor("the mention at the APNs fixture", () => apns.received[0]);
    const headers = firstRequest.headers;
    const reference = headers["apns-id"];
    assert.deepEqual(JSON.parse(firstRequest.body), {
      aps: { alert: { title: "Eldstad", body: "You were mentioned." }, sound: "default", "mutable-content": 1 },
      origin: app.origin, path: `/messages/${first.id}`, readReference: reference,
    });
    const unknown = randomUUID();
    await write(readState(reference), { cookie: noraCookie, origin: "https://example.test" }, 403);
    assert.deepEqual(await json(readState(reference, unknown), { cookie: noraCookie }), { readReferences: [] });
    await write(`/api/chat/activity/mentions/${first.id}/read`, post({}, noraCookie), 204);
    await write(`/api/chat/read?channelId=${channelId}`, post({ threadId: null, through: first.sequence }, johnnyCookie), 200);
    assert.deepEqual(await json(readState(reference), { cookie: johnnyCookie }), { readReferences: [] }, "their own read receipt does not authorize another account's notice");
    const confirmed = await request(readState(reference, reference.toUpperCase(), unknown), { cookie: secondNoraCookie });
    assert.equal(confirmed.headers.get("cache-control"), "no-store");
    assert.deepEqual(await confirmed.json(), { readReferences: [reference] });
    await pool.query("update workspace_push_relay_destinations set expires_at = now() - interval '1 second' where reference = $1", [reference]);
    assert.deepEqual(await json(readState(reference), { cookie: noraCookie }), { readReferences: [] });
    assert.equal(headers[":method"], "POST");
    assert.equal(headers[":path"], `/3/device/${device.token}`);
    assert.equal(headers["apns-topic"], "cloud.eldstad.app");
    assert.equal(headers["apns-push-type"], "alert");
    assert.deepEqual(await nativeJobs(first.id), [{ id: headers["apns-id"], subscription_id: null }]);
    const authorization = /^bearer ([^.]+)\.([^.]+)\.([^.]+)$/.exec(headers.authorization);
    assert.ok(authorization);
    const [, header, claims, signature] = authorization;
    const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    assert.deepEqual(decode(header), { alg: "ES256", kid: keyId });
    assert.equal(decode(claims).iss, teamId);
    assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), {
      key: publicKey, dsaEncoding: "ieee-p1363",
    }, Buffer.from(signature, "base64url")));
    assert.equal((await mention("private fixture text", firstKey)).id, first.id);

    const read = await mention("read before dispatch");
    assert.equal((await nativeJobs(read.id)).length, 1, "The read race starts with a real queued job.");
    await write(`/api/chat/read?channelId=${channelId}`, post({ threadId: null, through: read.sequence }, noraCookie), 200);
    apns.release();
    await waitFor("the worker to discard the already-read job", async () => (await nativeJobs(read.id)).length === 0);
    assert.equal(apns.received.length, 1);
  } finally {
    apns.release();
  }

  await write(subscriptionPath, remove(device.installationId, noraCookie), 204);
  assert.equal(await subscription(device.installationId), undefined);
  assert.deepEqual(await nativeJobs((await mention("after disable")).id), []);
  await write(subscriptionPath, put(device, noraCookie), 204);

  apns.holdNext();
  const held = await mention("hold the worker for sign-out");
  try {
    const request = await waitFor("the held APNs request before sign-out", () => apns.received[1]);
    assert.equal(JSON.parse(request.body).path, `/messages/${held.id}`);
    const pending = await mention("signed out before dispatch");
    assert.equal((await nativeJobs(pending.id)).length, 1, "The sign-out race starts with a real queued job.");
    await write("/api/auth/sign-out", { method: "POST", cookie: noraCookie }, 200);
    await write(subscriptionPath, put(device, noraCookie), 401);
    assert.equal(await subscription(device.installationId), undefined);
    assert.deepEqual(await nativeJobs(pending.id), []);
    assert.deepEqual(await nativeJobs((await mention("after sign-out")).id), []);
  } finally {
    apns.release();
  }
  assert.equal(apns.received.length, 2);

  const previewKeys = generateKeyPairSync("x25519");
  const previewKey = previewKeys.publicKey.export({ format: "jwk" }).x;
  assert.ok(previewKey);
  await write(subscriptionPath, put({ ...device, previewKey: "invalid" }, secondNoraCookie), 400);
  await write(subscriptionPath, put({ ...device, previewKey }, secondNoraCookie), 204);
  const previewMessage = await mention("private preview text");
  const previewRequest = await waitFor("the encrypted preview at the APNs fixture", () => apns.received[2]);
  assert.ok(!previewRequest.body.includes("private preview text"));
  assert.ok(!previewRequest.body.includes("Johnny"));
  const previewPayload = JSON.parse(previewRequest.body);
  const { preview, ...genericAlert } = previewPayload;
  assert.deepEqual(genericAlert, {
    aps: { alert: { title: "Eldstad", body: "You were mentioned." }, sound: "default", "mutable-content": 1 },
    origin: app.origin, path: `/messages/${previewMessage.id}`, readReference: previewRequest.headers["apns-id"],
  });
  const ephemeral = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x: preview.ephemeralKey } });
  const shared = diffieHellman({ privateKey: previewKeys.privateKey, publicKey: ephemeral });
  const key = Buffer.from(hkdfSync("sha256", shared, "", "eldstad-notification-preview-v1", 32));
  const box = Buffer.from(preview.box, "base64url");
  function decrypt(origin, path) {
    const decipher = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${origin}\n${path}`));
    decipher.setAuthTag(box.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(box.subarray(12, -16)), decipher.final()]).toString("utf8"));
  }
  const decoded = decrypt(previewPayload.origin, previewPayload.path);
  assert.match(decoded.title, /Johnny.*#general/);
  assert.match(decoded.body, /private preview text/);
  assert.throws(() => decrypt("https://other.example", previewPayload.path));
  assert.throws(() => decrypt(previewPayload.origin, `/messages/${randomUUID()}`));

  await write(subscriptionPath, put(device, secondNoraCookie), 204);
  const afterOptOut = await mention("after preview opt-out");
  const genericRequest = await waitFor("the generic alert after preview opt-out", () => apns.received[3]);
  assert.deepEqual(JSON.parse(genericRequest.body), {
    aps: { alert: { title: "Eldstad", body: "You were mentioned." }, sound: "default", "mutable-content": 1 },
    origin: app.origin, path: `/messages/${afterOptOut.id}`, readReference: genericRequest.headers["apns-id"],
  });

  await app.close();
  app = await startApp(t, database, uploads, authSecret, apns);
  assert.deepEqual(await json(nativePath, { cookie: secondNoraCookie }), { available: false, accountId: nora.id, previews: true });
  assert.equal((await subscription(device.installationId))?.user_id, nora.id);
  assert.deepEqual(await nativeJobs((await mention("after the server disabled APNs")).id), []);
  await write(subscriptionPath, put(device, secondNoraCookie), 503);
  await write(subscriptionPath, remove(device.installationId, secondNoraCookie), 204);
  assert.equal(await subscription(device.installationId), undefined);
});
