import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "../apps/server/node_modules/pg/lib/index.js";
import { createPushRelayService } from "../apps/server/dist/push-relay-service.js";
import { PushRelayStore } from "../apps/server/dist/push-relay-service-store.js";

const database = process.env.ELDSTAD_PUSH_RELAY_TEST_DATABASE_URL;
const { Pool } = pg;
const uuid = () => randomUUID();
const secret = (length = 32) => randomBytes(length).toString("base64url");
const device = () => randomBytes(32).toString("hex");

test("the relay pairs, delivers, and revokes across isolated instances", {
  skip: database ? false : "Set ELDSTAD_PUSH_RELAY_TEST_DATABASE_URL to an empty disposable database on loopback.",
}, async (t) => {
  const url = new URL(database);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.port);
  const pool = new Pool({ connectionString: url.href });
  t.after(() => pool.end());
  const exists = await pool.query("select to_regnamespace('eldstad_push_relay') as schema");
  assert.equal(exists.rows[0].schema, null, "The relay test needs a fresh disposable database.");
  const storageKey = randomBytes(32);
  const store = new PushRelayStore(pool, storageKey);
  await store.initialize();
  await store.initialize();

  const operator = secret();
  const sends = [];
  let performSend = async () => "done";
  const app = createPushRelayService(store, async (token, payload, appleId, _signal, expiresAt) => {
    sends.push({ token, payload: JSON.parse(payload), appleId, expiresAt });
    return performSend();
  }, Buffer.from(operator, "base64url"));
  t.after(() => app.close());

  async function request(method, url, expected, token, body) {
    const response = await app.inject({
      method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body,
    });
    assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`);
    return response.body ? response.json() : undefined;
  }
  const first = { id: uuid(), bearer: secret(), origin: "https://private.workspace.local" };
  const second = { id: uuid(), bearer: secret(), origin: "https://another.workspace.local" };
  const instancePath = (instance, suffix = "") => `/v1/instances/${instance.id}${suffix}`;
  const setUp = (instance, expected = 200) =>
    request("PUT", instancePath(instance), expected, instance.bearer, { origin: instance.origin });
  const pair = (instance, expected = 200) =>
    request("POST", instancePath(instance, "/pairings"), expected, instance.bearer, {});
  const redeem = (ticket, workspaceId, token, status = 200) =>
    request("POST", "/v1/pairings/redeem", status, undefined, { ticket, workspaceId, token });
  const activate = (instance, registrationId, ticket, workspaceId, status = 204) =>
    request("POST", instancePath(instance, `/registrations/${registrationId}/activate`), status,
      instance.bearer, { ticket, workspaceId });
  const deliver = (instance, payload, expected = 200) =>
    request("POST", instancePath(instance, "/deliveries"), expected, instance.bearer, payload);
  const event = (registrationId) => ({
    registrationId, eventId: uuid(), reference: uuid(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });

  assert.deepEqual(await request("GET", "/healthz", 200), { ready: true });
  assert.deepEqual(await setUp(first), { status: "pending" });
  assert.deepEqual(await setUp(first), { status: "pending" });
  await setUp({ ...first, bearer: secret() }, 404);
  await setUp({ ...first, origin: "https://unrelated.workspace.local" }, 409);
  await pair(first, 403);
  await request("POST", instancePath(first, "/approve"), 403, first.bearer);
  await request("GET", "/v1/enrollments", 401);
  const pending = await request("GET", "/v1/enrollments", 200, operator);
  assert.equal(pending.enrollments[0].instanceId, first.id);
  assert.equal(pending.enrollments[0].origin, first.origin);
  assert.deepEqual(await request("POST", instancePath(first, "/approve"), 200, operator), { status: "connected" });
  assert.deepEqual(await request("GET", instancePath(first), 200, first.bearer), { status: "connected" });
  await setUp(second);
  await request("POST", instancePath(second, "/approve"), 200, operator);

  const expiredPairing = await pair(first);
  await pool.query("update eldstad_push_relay.pairings set expires_at = now() - interval '1 minute'");
  await redeem(expiredPairing.ticket, uuid(), device(), 404);
  const paired = await pair(first);
  const workspaceId = uuid();
  const deviceToken = device();
  const pendingRegistration = await redeem(paired.ticket, workspaceId, deviceToken.toUpperCase());
  await redeem(paired.ticket, workspaceId, deviceToken, 404);
  assert.deepEqual(await deliver(first, event(pendingRegistration.registrationId)), { outcome: "gone" });
  await activate(second, pendingRegistration.registrationId, paired.ticket, workspaceId, 404);
  await activate(first, pendingRegistration.registrationId, paired.ticket, uuid(), 404);
  await activate(first, pendingRegistration.registrationId, secret(), workspaceId, 404);
  await activate(first, pendingRegistration.registrationId, paired.ticket, workspaceId);
  await activate(first, pendingRegistration.registrationId, paired.ticket, workspaceId);
  const stored = await pool.query("select * from eldstad_push_relay.registrations where id = $1", [pendingRegistration.registrationId]);
  assert.doesNotMatch(JSON.stringify(stored.rows[0]), new RegExp(deviceToken));
  assert.notDeepEqual(stored.rows[0].encrypted_token, Buffer.from(deviceToken));
  assert.deepEqual(await deliver(second, event(pendingRegistration.registrationId)), { outcome: "gone" });
  await request("DELETE", instancePath(second, `/registrations/${pendingRegistration.registrationId}`), 204, second.bearer);
  await request("DELETE", `/v1/registrations/${pendingRegistration.registrationId}`, 204, second.bearer);

  const generic = event(pendingRegistration.registrationId);
  await deliver(first, { ...generic, origin: first.origin, aps: { alert: "unexpected" } }, 400);
  assert.deepEqual(await deliver(first, generic), { outcome: "done" });
  assert.deepEqual(await deliver(first, generic), { outcome: "done" });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].token, deviceToken);
  assert.equal(sends[0].expiresAt, new Date(generic.expiresAt).getTime());
  assert.deepEqual(sends[0].payload, {
    aps: { alert: { title: "Eldstad", body: "You were mentioned in Eldstad." }, sound: "default" },
    workspaceId, reference: generic.reference,
  });
  await deliver(first, { ...generic, reference: uuid() }, 409);

  const previewEvent = { ...event(pendingRegistration.registrationId), preview: { ephemeralKey: secret(), box: secret(128) } };
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  performSend = async () => { entered.resolve(); return gate.promise; };
  const inflight = deliver(first, previewEvent);
  await entered.promise;
  assert.deepEqual(await deliver(first, previewEvent), { outcome: "retry" });
  gate.resolve("retry");
  assert.deepEqual(await inflight, { outcome: "retry" });
  performSend = async () => "done";
  assert.deepEqual(await deliver(first, { ...previewEvent, preview: { ...previewEvent.preview, box: secret(128) } }), { outcome: "done" });
  assert.equal(sends[1].appleId, sends[2].appleId);
  assert.deepEqual(sends[1].payload.preview, previewEvent.preview);
  assert.equal(sends[1].payload.aps["mutable-content"], 1);
  assert.equal(sends.length, 3);

  const interruptedPairing = await pair(first);
  const interrupted = await redeem(interruptedPairing.ticket, workspaceId, device());
  await activate(first, interrupted.registrationId, interruptedPairing.ticket, workspaceId);
  // The device revokes its new receipt if the workspace misses Dash's response and rolls back.
  await request("DELETE", `/v1/registrations/${interrupted.registrationId}`, 204, interrupted.revokeToken);
  assert.deepEqual(await deliver(first, event(pendingRegistration.registrationId)), { outcome: "done" });

  const replacementPairing = await pair(first);
  const replacement = await redeem(replacementPairing.ticket, workspaceId, device());
  await activate(first, replacement.registrationId, replacementPairing.ticket, workspaceId);
  await request("DELETE", instancePath(first, `/registrations/${pendingRegistration.registrationId}`), 204, first.bearer);
  assert.deepEqual(await deliver(first, event(pendingRegistration.registrationId)), { outcome: "gone" });
  assert.deepEqual(await deliver(first, event(replacement.registrationId)), { outcome: "done" });
  await request("DELETE", `/v1/registrations/${replacement.registrationId}`, 204, replacement.revokeToken);
  assert.deepEqual(await deliver(first, event(replacement.registrationId)), { outcome: "gone" });

  const appleInvalidatedPairing = await pair(first);
  const appleInvalidated = await redeem(appleInvalidatedPairing.ticket, workspaceId, device());
  await activate(first, appleInvalidated.registrationId, appleInvalidatedPairing.ticket, workspaceId);
  performSend = async () => "gone";
  const dropped = event(appleInvalidated.registrationId);
  const before = sends.length;
  assert.deepEqual(await deliver(first, dropped), { outcome: "gone" });
  assert.deepEqual(await deliver(first, dropped), { outcome: "gone" });
  assert.equal(sends.length, before + 1);

  const orphanedPairing = await pair(first);
  assert.deepEqual(await request("POST", instancePath(first, "/revoke"), 200, operator), { status: "disconnected" });
  await pair(first, 403);
  await redeem(orphanedPairing.ticket, workspaceId, device(), 404);
  await request("POST", instancePath(first, "/approve"), 404, operator);
});
