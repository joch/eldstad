import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type ServerHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApplePushTransport, readApplePushConfig } from "./apns.js";

const teamId = "0000000001";
const keyId = "0000000002";
const token = "ab".repeat(32);
const notificationId = "41cf32c4-834b-42b4-9391-ca5981168c9f";
const payload = JSON.stringify({ aps: { alert: "You were mentioned." } });

test("APNs configuration needs a complete set and a P-256 private key", (context) => {
  assert.equal(readApplePushConfig({}), undefined);
  assert.throws(() => readApplePushConfig({ ELDSTAD_APNS_TEAM_ID: teamId }), /Set all three/);
  const directory = mkdtempSync(join(tmpdir(), "eldstad-apns-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "key.p8");
  const env = { ELDSTAD_APNS_TEAM_ID: teamId, ELDSTAD_APNS_KEY_ID: keyId, ELDSTAD_APNS_KEY_FILE: file };
  writeFileSync(file, "unexpected key contents");
  assert.throws(() => readApplePushConfig(env), /P-256 private key/);
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  writeFileSync(file, key.export({ type: "pkcs8", format: "pem" }));
  assert.equal(readApplePushConfig(env)?.teamId, teamId);
  assert.throws(() => readApplePushConfig({ ...env, ELDSTAD_APNS_KEY_ID: "invalid" }), /10-character/);
});

test("APNs sends private, signed HTTP/2 requests and reuses the connection and provider token", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const server = createServer();
  const requests: { authorization: string; payload: string; path: string; headers: Record<string, unknown> }[] = [];
  let connectionCount = 0;
  let failures = 0;
  let responseStatus = 200;
  let clock = 1_800_000_000_000;
  server.on("session", () => { connectionCount++; });
  server.on("stream", (stream: ServerHttp2Stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (part) => { body += part; });
    stream.on("end", () => {
      requests.push({ authorization: String(headers.authorization), payload: body, path: String(headers[":path"]), headers });
      stream.respond({ ":status": responseStatus });
      stream.end();
    });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = createApplePushTransport({ teamId, keyId, privateKey }, () => { failures++; },
    () => connect(`http://127.0.0.1:${address.port}`), () => clock);
  try {
    const signal = new AbortController().signal;
    assert.equal(await client.send(token, payload, notificationId, signal), "done");
    responseStatus = 410;
    assert.equal(await client.send(token, payload, notificationId, signal), "gone");
    responseStatus = 429;
    assert.equal(await client.send(token, payload, notificationId, signal), "retry");
    responseStatus = 403;
    assert.equal(await client.send(token, payload, notificationId, signal), "retry");
    assert.equal(failures, 1);
    assert.equal(connectionCount, 1);
    assert.equal(new Set(requests.map((request) => request.authorization)).size, 1);

    const first = requests[0]!;
    assert.equal(first.path, `/3/device/${token}`);
    assert.equal(first.headers[":method"], "POST");
    assert.equal(first.headers["apns-topic"], "cloud.eldstad.app");
    assert.equal(first.headers["apns-push-type"], "alert");
    assert.equal(first.headers["apns-id"], notificationId);
    assert.equal(first.headers["apns-expiration"], "1800000060");
    assert.equal(first.payload, payload);

    const [header, claims, signature] = first.authorization.slice("bearer ".length).split(".");
    assert(header && claims && signature);
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "ES256", kid: keyId });
    assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url").toString()), { iss: teamId, iat: 1_800_000_000 });
    assert.equal(verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url")), true);

    clock += 50 * 60 * 1000;
    responseStatus = 200;
    assert.equal(await client.send(token, payload, notificationId, signal), "done");
    assert.notEqual(requests.at(-1)?.authorization, first.authorization);
    assert.equal(await client.send(token, payload, notificationId, signal, clock + 10_000), "done");
    assert.equal(requests.at(-1)?.headers["apns-expiration"], String(clock / 1000 + 10));
    const sent = requests.length;
    assert.equal(await client.send(token, payload, notificationId, signal, clock - 1), "done");
    assert.equal(requests.length, sent);
  } finally {
    client.close();
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});
