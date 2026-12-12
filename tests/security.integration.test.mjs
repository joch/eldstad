import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { virtualPasskey } from "./webauthn-authenticator-fixture.mjs";

const databaseSetting = process.env.ELDSTAD_SECURITY_TEST_DATABASE_URL;
const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
const serverEntry = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const passkeyPath = "/api/auth/passkey";
const sessionsPath = "/api/auth/sessions";
const secret = () => randomBytes(32).toString("base64url");

async function startWorkspace(t, database, setupToken) {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const origin = `http://localhost:${port}`;
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-security-test-"));
  const app = spawn(process.execPath, [serverEntry], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(),
      ELDSTAD_DEMO: "false", ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads,
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  app.stdout.on("data", (chunk) => { logs = (logs + chunk).slice(-12_000); });
  app.stderr.on("data", (chunk) => { logs = (logs + chunk).slice(-12_000); });
  app.on("error", (error) => { logs += error.message; });
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null && app.pid) {
      const exited = once(app, "exit");
      app.kill("SIGTERM");
      const forceStop = setTimeout(() => app.kill("SIGKILL"), 4_000);
      try { await exited; } finally { clearTimeout(forceStop); }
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

function cookiesFrom(response, previous = "") {
  const jar = new Map();
  for (const cookie of [...previous.split("; "), ...response.headers.getSetCookie()]) {
    const pair = cookie.split(";", 1)[0];
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

test("members register and use passkeys, and revoke only their other sessions", {
  skip: !databaseSetting && "Set ELDSTAD_SECURITY_TEST_DATABASE_URL to a fresh disposable PostgreSQL database on loopback.",
  timeout: 90_000,
}, async (t) => {
  const database = new URL(databaseSetting);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) && database.port);
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const existing = await pool.query("select tablename from pg_catalog.pg_tables where schemaname = current_schema() limit 1");
  assert.equal(existing.rowCount, 0, "Use a fresh disposable database. This test runs migrations and creates accounts.");

  const setupToken = secret();
  const { origin, logs } = await startWorkspace(t, database, setupToken);
  const post = (body, cookie, userAgent) => ({ method: "POST", body, cookie, userAgent });
  async function request(path, { method = "GET", body, cookie, userAgent, from = origin } = {}, expected) {
    const response = await fetch(origin + path, {
      method, redirect: "error", signal: AbortSignal.timeout(8_000),
      headers: {
        Origin: from, ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(cookie && { Cookie: cookie }), ...(userAgent && { "User-Agent": userAgent }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (expected !== undefined && response.status !== expected) {
      assert.fail(`${method} ${path} expected ${expected}, received ${response.status}.\n${await response.text()}\n${logs()}`);
    }
    return response;
  }
  async function reject(path, options, expected) {
    const response = await request(path, options);
    assert.ok(response.status >= 400 && response.status < 500, `${path} expected rejection, got ${response.status}`);
    if (expected) assert.equal(response.status, expected);
    assert.ok(!response.headers.getSetCookie().some((cookie) => /session_token=[^;]+/.test(cookie)));
    await response.body?.cancel();
  }
  const json = async (path, options) => (await request(path, options, 200)).json();
  const session = (cookie) => json("/api/session", { cookie });
  const passkeys = (cookie) => json(`${passkeyPath}/list-user-passkeys`, { cookie });
  async function sessions(cookie) {
    const response = await request(sessionsPath, { cookie }, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { sessions: list } = await response.json();
    assert.ok(list.every((entry) => !("token" in entry) && !("ipAddress" in entry)), "Session secrets and IP addresses stay server-side");
    assert.equal(list.filter(({ current }) => current).length, 1);
    for (const { id, createdAt, expiresAt } of list) {
      assert.equal(typeof id, "string");
      assert.ok(Date.parse(createdAt) < Date.parse(expiresAt));
    }
    return list;
  }
  async function passwordSignIn({ email, password }, userAgent) {
    const response = await request("/api/auth/sign-in/email", post({ email, password }, undefined, userAgent), 200);
    const cookie = cookiesFrom(response);
    await response.body.cancel();
    assert.ok(cookie);
    return cookie;
  }
  async function register(key, name, cookie) {
    const response = await request(`${passkeyPath}/generate-register-options?name=${encodeURIComponent(name)}`, { cookie }, 200);
    const challengeCookie = cookiesFrom(response, cookie);
    assert.notEqual(challengeCookie, cookie, "Registration binds its challenge to this browser");
    const options = await response.json();
    assert.equal(options.rp.id, "localhost");
    assert.equal(options.authenticatorSelection.residentKey, "required");
    assert.equal(options.authenticatorSelection.userVerification, "required");
    assert.ok(options.pubKeyCredParams.some(({ alg }) => alg === -7));
    const credential = key.register(options, origin);
    return json(`${passkeyPath}/verify-registration`, post({ response: credential, name }, challengeCookie));
  }
  async function authentication(key, options = {}) {
    const response = await request(`${passkeyPath}/generate-authenticate-options`, {}, 200);
    const challengeCookie = cookiesFrom(response);
    assert.ok(challengeCookie);
    const challenge = await response.json();
    assert.equal(challenge.rpId, "localhost");
    assert.equal(challenge.userVerification, "required");
    const assertion = key.authenticate(challenge, options.webAuthnOrigin ?? origin, options);
    return post({ response: assertion }, challengeCookie, options.userAgent);
  }

  const initial = await session();
  assert.equal(initial.setupRequired, true);
  assert.equal(initial.passkeySignIn, false);
  const owner = { name: "Security Owner", email: "security-owner@example.test", password: secret() };
  await request("/api/workspace/setup", post({ ...owner, token: setupToken, workspaceName: "Security review" }), 201);
  assert.equal((await session()).passkeySignIn, true);
  await reject(`${passkeyPath}/generate-register-options`, {}, 401);
  await reject(sessionsPath, {}, 401);

  const ownerCookie = await passwordSignIn(owner, "Security test owner browser");
  const ownerId = (await session(ownerCookie)).user.id;
  await t.test("only active, valid browser sessions renew", async () => {
    const refresh = "/api/session/refresh";
    const cookie = await passwordSignIn(owner, "Active browser");
    const current = async () => (await sessions(cookie)).find((entry) => entry.current);
    const original = await current();
    assert.ok(Math.abs(Date.parse(original.expiresAt) - Date.now() - 7 * 86400_000) < 60_000);
    await pool.query(`update "session" set "expiresAt" = now() + interval '5 days' where id = $1`, [original.id]);
    assert.equal((await session(cookie)).user.id, ownerId);
    assert.ok(Date.parse((await current()).expiresAt) < Date.now() + 6 * 86400_000, "Passive probes don't renew");
    const renewed = await request(refresh, post({}, cookie), 204);
    assert.ok(renewed.headers.getSetCookie().some((value) => value.includes("session_token=") && /Max-Age=604800/i.test(value)));
    assert.equal((await current()).id, original.id);
    assert.ok(Date.parse((await current()).expiresAt) > Date.now() + 6 * 86400_000);
    assert.equal((await request(refresh, post({}, cookie), 204)).headers.getSetCookie().length, 0);
    await request("/api/auth/sign-out", post({}, cookie), 200);
    await reject(refresh, post({}, cookie), 401);
    assert.equal((await session(cookie)).user, null);
  });

  const member = { name: "Security Member", email: "security-member@example.test", password: secret() };
  const invitationResponse = await request("/api/workspace/invites", post({ email: member.email }, ownerCookie), 201);
  const invitation = new URL((await invitationResponse.json()).url);
  await request("/api/workspace/join", post({ ...member, token: invitation.hash.slice(1) }), 201);
  const memberCookie = await passwordSignIn(member, "Security test member browser");
  assert.deepEqual(await passkeys(memberCookie), []);
  const memberId = (await session(memberCookie)).user.id;

  const firstKey = virtualPasskey();
  const secondKey = virtualPasskey();
  const memberKey = virtualPasskey();
  await register(firstKey, "Laptop", ownerCookie);
  await register(secondKey, "Backup key", ownerCookie);
  await register(memberKey, "Member key", memberCookie);
  const registered = await passkeys(ownerCookie);
  assert.deepEqual(registered.map(({ name }) => name).sort(), ["Backup key", "Laptop"]);
  const laptopId = registered.find(({ name }) => name === "Laptop").id;
  const rename = { id: laptopId, name: "Everyday key" };
  await reject(`${passkeyPath}/update-passkey`, post(rename, memberCookie));
  await reject(`${passkeyPath}/delete-passkey`, post({ id: laptopId }, memberCookie), 404);
  await json(`${passkeyPath}/update-passkey`, post(rename, ownerCookie));
  assert.deepEqual((await passkeys(ownerCookie)).map(({ name }) => name).sort(), ["Backup key", "Everyday key"]);

  await reject(`${passkeyPath}/verify-authentication`, await authentication(firstKey, { userVerified: false }));
  await reject(`${passkeyPath}/verify-authentication`, await authentication(firstKey, { webAuthnOrigin: "https://wrong-origin.example.test" }));
  const firstAssertion = await authentication(firstKey, { userAgent: "Security test passkey browser" });
  await reject(`${passkeyPath}/verify-authentication`, { ...firstAssertion, cookie: undefined });
  const signedIn = await request(`${passkeyPath}/verify-authentication`, firstAssertion, 200);
  const passkeyCookie = cookiesFrom(signedIn, firstAssertion.cookie);
  await signedIn.body.cancel();
  assert.equal((await session(passkeyCookie)).user.id, ownerId);
  await reject(`${passkeyPath}/verify-authentication`, firstAssertion);

  const signInPolicyPath = "/api/workspace/sign-in-policy";
  const { allowed } = await json(signInPolicyPath, { cookie: ownerCookie });
  const updateSignInPolicy = (body) => json(signInPolicyPath, { method: "PATCH", body, cookie: ownerCookie });
  const pendingPasskey = await authentication(secondKey);
  const disabledPasskeys = await updateSignInPolicy({ ...allowed, passkey: false });
  assert.equal(disabledPasskeys.available.passkey, true);
  assert.equal(disabledPasskeys.allowed.passkey, false);
  assert.equal((await session()).passkeySignIn, false);
  await reject(`${passkeyPath}/generate-authenticate-options`);
  await reject(`${passkeyPath}/verify-authentication`, pendingPasskey);
  assert.equal((await session(passkeyCookie)).user.id, ownerId, "A passkey session survives disabling new passkey sign-ins");
  await updateSignInPolicy(allowed);
  assert.equal((await session()).passkeySignIn, true);

  const ownerSessions = await sessions(ownerCookie);
  assert.equal(ownerSessions.length, 2);
  assert.equal(ownerSessions.find(({ current }) => current).userAgent, "Security test owner browser");
  const currentId = ownerSessions.find(({ current }) => current).id;
  const otherId = ownerSessions.find(({ current }) => !current).id;
  assert.notEqual(otherId, currentId);
  const memberSession = (await sessions(memberCookie))[0];
  assert.ok(!ownerSessions.some(({ id }) => id === memberSession.id));
  await reject(`${sessionsPath}/revoke`, post({ id: currentId }, ownerCookie), 400);
  await request(`${sessionsPath}/revoke`, post({ id: memberSession.id }, ownerCookie), 204);
  assert.equal((await session(memberCookie)).user.email, member.email);
  await reject(`${sessionsPath}/revoke`, { ...post({ id: otherId }, ownerCookie), from: "https://wrong-origin.example.test" }, 403);
  assert.equal((await session(passkeyCookie)).user.id, ownerId);

  const stream = await request("/api/chat/events", { cookie: passkeyCookie }, 200);
  const reader = stream.body.getReader();
  const opening = await reader.read();
  assert.match(Buffer.from(opening.value).toString(), /: connected/);
  await Promise.all(Array.from({ length: 2 }, () => request(`${sessionsPath}/revoke`, post({ id: otherId }, ownerCookie), 204)));
  assert.equal((await session(passkeyCookie)).user, null);
  await reject(sessionsPath, { cookie: passkeyCookie }, 401);
  await reject("/api/session/refresh", post({}, passkeyCookie), 401);
  let closed = false;
  while (!closed) ({ done: closed } = await reader.read());

  const backupAssertion = await authentication(secondKey);
  const backupResponse = await request(`${passkeyPath}/verify-authentication`, backupAssertion, 200);
  const backupCookie = cookiesFrom(backupResponse);
  await backupResponse.body.cancel();
  assert.equal((await session(backupCookie)).user.id, ownerId);
  await request(`${sessionsPath}/revoke-others`, post({}, ownerCookie), 204);
  assert.equal((await session(backupCookie)).user, null);
  assert.equal((await session(memberCookie)).user.email, member.email);
  assert.deepEqual((await sessions(ownerCookie)).map(({ id }) => id), [currentId]);

  await json(`${passkeyPath}/delete-passkey`, post({ id: laptopId }, ownerCookie));
  assert.deepEqual((await passkeys(ownerCookie)).map(({ name }) => name), ["Backup key"]);
  await reject(`${passkeyPath}/verify-authentication`, await authentication(firstKey));
  assert.equal((await session(ownerCookie)).user.id, ownerId);

  await request(`/api/workspace/members/${memberId}`, { method: "DELETE", cookie: ownerCookie }, 204);
  assert.equal((await session(memberCookie)).user, null);
  const formerMemberAssertion = await authentication(memberKey);
  const formerMember = await request(`${passkeyPath}/verify-authentication`, formerMemberAssertion);
  assert.ok(!formerMember.ok, "A revoked member's passkey cannot open a new session");
  assert.equal((await session(cookiesFrom(formerMember))).user, null);
  await formerMember.body?.cancel();

  // Model an existing member whose former login method is no longer available.
  const backupId = (await passkeys(ownerCookie))[0].id;
  await pool.query('update account set password = null where "providerId" = \'credential\' and "userId" = $1', [ownerId]);
  const lastMethod = await request(`${passkeyPath}/delete-passkey`, post({ id: backupId }, ownerCookie), 409);
  assert.equal((await lastMethod.json()).code, "LAST_SIGN_IN_METHOD");
  assert.deepEqual((await passkeys(ownerCookie)).map(({ id }) => id), [backupId]);

  await pool.query(`update "session" set "expiresAt" = now() - interval '1 minute' where id = $1`, [currentId]);
  await reject("/api/session/refresh", post({}, ownerCookie), 401);
  assert.equal((await session(ownerCookie)).user, null);
});
