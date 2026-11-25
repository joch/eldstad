import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const databaseSetting = process.env.ELDSTAD_2FA_TEST_DATABASE_URL;
const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
const serverEntry = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const resetCli = fileURLToPath(new URL("../apps/server/dist/reset-password.js", import.meta.url));
const run = promisify(execFile);
const twoFactorPath = "/api/auth/two-factor";
const secret = () => randomBytes(32).toString("base64url");

async function startWorkspace(t, database, setupToken) {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const origin = `http://localhost:${port}`;
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-2fa-test-"));
  const app = spawn(process.execPath, [serverEntry], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(),
      ELDSTAD_DEMO: "false", ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads,
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  app.stdout.on("data", (chunk) => { logs = (logs + chunk).slice(-8000); });
  app.stderr.on("data", (chunk) => { logs = (logs + chunk).slice(-8000); });
  app.on("error", (error) => { logs += error.message; });
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null && app.pid) {
      const exited = once(app, "exit");
      app.kill("SIGTERM");
      const forceStop = setTimeout(() => app.kill("SIGKILL"), 4000);
      try { await exited; } finally { clearTimeout(forceStop); }
    }
    await rm(uploads, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (app.exitCode !== null || app.signalCode !== null || !app.pid) break;
    const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    await health?.body?.cancel();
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
    if (value && !/;\s*max-age=0(?:;|$)/i.test(cookie)) jar.set(name, value);
    else jar.delete(name);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function decodeBase32(encoded) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = [];
  let bits = 0;
  let remainder = 0;
  for (const character of encoded.toUpperCase().replace(/=+$/, "")) {
    const digit = alphabet.indexOf(character);
    assert.ok(digit >= 0, "Authenticator setup uses a Base32 key");
    remainder = (remainder << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(remainder >> bits);
      remainder &= (1 << bits) - 1;
    }
  }
  return Buffer.from(bytes);
}

function authenticator(setupUri) {
  const uri = new URL(setupUri);
  assert.equal(uri.protocol, "otpauth:");
  assert.equal(uri.hostname, "totp");
  const key = decodeBase32(uri.searchParams.get("secret") ?? "");
  const digits = Number(uri.searchParams.get("digits") ?? 6);
  const period = Number(uri.searchParams.get("period") ?? 30);
  assert.ok(key.length > 0);
  assert.equal(digits, 6);
  assert.equal(period, 30);
  function codeAt(step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac("sha1", key).update(counter).digest();
    const offset = digest.at(-1) & 0xf;
    return String((digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits)).padStart(digits, "0");
  }
  const step = () => Math.floor(Date.now() / 1000 / period);
  return {
    code: () => codeAt(step()),
    invalidCode: () => {
      const current = step();
      const nearby = new Set(Array.from({ length: 5 }, (_, offset) => codeAt(current + offset - 2)));
      return ["123456", "654321", "000000", "111111", "222222", "999999"].find((code) => !nearby.has(code));
    },
  };
}

test("password two-factor enrollment, recovery codes, and password reset enforce the second factor", {
  skip: !databaseSetting && "Set ELDSTAD_2FA_TEST_DATABASE_URL to a fresh disposable PostgreSQL database on loopback.",
  timeout: 120_000,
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
  const post = (body, cookie, from) => ({ method: "POST", body, cookie, from });
  async function request(path, { method = "GET", body, cookie, from = origin } = {}, expected = 200) {
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      const response = await fetch(origin + path, {
        method, redirect: "error", signal: AbortSignal.timeout(8000),
        headers: {
          Origin: from, ...(body !== undefined && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }),
        },
        body: body === undefined ? undefined : JSON.stringify(typeof body === "function" ? body() : body),
      });
      if (response.status === expected || (expected === "rejected" && response.status >= 400 && response.status < 429)) return response;
      const retryAfter = Number(response.headers.get("x-retry-after") ?? response.headers.get("retry-after"));
      await response.body?.cancel();
      if (response.status === 429 && attempt < 2 && retryAfter > 0 && retryAfter <= 10) {
        await wait(retryAfter * 1000 + 100);
        continue;
      }
      assert.fail(`${method} ${path} expected ${expected}, received ${response.status}.\n${logs()}`);
    }
  }
  const json = async (path, options) => (await request(path, options)).json();
  const factor = (action, body, cookie, expected) => request(`${twoFactorPath}/${action}`, post(body, cookie), expected);
  const session = (cookie) => json("/api/session", { cookie });
  const status = (cookie) => json(`${twoFactorPath}/status`, { cookie });
  async function reject(action, body, cookie, expected = "rejected") {
    const response = await factor(action, body, cookie, expected);
    assert.ok(!response.headers.getSetCookie().some((value) => /session_token=[^;]+/.test(value)), "Rejected 2FA attempts cannot set a session");
    await response.body?.cancel();
  }
  async function passwordSignIn(email, password, pending = false) {
    const response = await request("/api/auth/sign-in/email", post({ email, password }));
    const cookie = cookiesFrom(response);
    const body = await response.json();
    assert.ok(cookie);
    if (pending) {
      assert.equal(body.twoFactorRedirect, true);
      assert.ok(!body.token && !body.user, "First factor cannot expose a session or user");
      assert.equal((await session(cookie)).user, null);
      assert.ok(!cookie.includes("eldstad.session_token="));
    } else {
      assert.ok(!body.twoFactorRedirect);
      assert.equal((await session(cookie)).user.email, email);
    }
    return cookie;
  }
  async function finish(action, body, challengeCookie, ownerId) {
    const response = await factor(action, body, challengeCookie);
    const cookie = cookiesFrom(response, challengeCookie);
    assert.equal((await session(cookie)).user.id, ownerId);
    assert.ok(!cookie.includes("eldstad.trust_device="), "Authentication still requires the second factor on future sign-ins");
    await response.body?.cancel();
    return cookie;
  }

  const owner = { name: "2FA Owner", email: "two-factor-owner@example.test", password: secret() };
  await (await request("/api/workspace/setup", post({ ...owner, token: setupToken, workspaceName: "Two-factor review" }), 201)).body?.cancel();
  const originalCookie = await passwordSignIn(owner.email, owner.password);
  const ownerId = (await session(originalCookie)).user.id;
  assert.deepEqual(await status(originalCookie), { available: true, enabled: false });
  await (await request(`${twoFactorPath}/status`, {}, 401)).body?.cancel();
  await reject("enable", { password: owner.password }, undefined, 401);
  await reject("enable", { password: secret() }, originalCookie);
  await reject("enable", { password: owner.password, method: "otp" }, originalCookie, 400);

  const enrolled = await (await factor("enable", { password: owner.password }, originalCookie)).json();
  assert.equal(enrolled.method, "totp");
  assert.ok(enrolled.backupCodes.length > 1);
  assert.equal(new Set(enrolled.backupCodes).size, enrolled.backupCodes.length);
  const totp = authenticator(enrolled.totpURI);
  assert.deepEqual(await status(originalCookie), { available: true, enabled: false });
  await reject("confirm-setup", () => ({ code: totp.code() }), undefined, 401);
  await reject("confirm-setup", () => ({ code: totp.invalidCode() }), originalCookie);
  const confirm = await factor("confirm-setup", () => ({ code: totp.code() }), originalCookie);
  assert.deepEqual(await confirm.json(), { status: true });
  const enrolledCookie = cookiesFrom(confirm, originalCookie);
  assert.notEqual(enrolledCookie, originalCookie);
  assert.equal((await session(originalCookie)).user, null);
  assert.equal((await session(enrolledCookie)).user.id, ownerId);
  assert.deepEqual(await status(enrolledCookie), { available: true, enabled: true });
  await reject("enable", { password: owner.password }, enrolledCookie);

  const member = { name: "2FA Member", email: "two-factor-member@example.test", password: secret() };
  const invitation = await (await request("/api/workspace/invites", post({ email: member.email }, enrolledCookie), 201)).json();
  await (await request("/api/workspace/join", post({ ...member, token: new URL(invitation.url).hash.slice(1) }), 201)).body?.cancel();
  const memberCookie = await passwordSignIn(member.email, member.password);
  assert.deepEqual(await status(memberCookie), { available: true, enabled: false });
  await reject("generate-backup-codes", { password: owner.password }, memberCookie);
  await reject("confirm-setup", () => ({ code: totp.code() }), memberCookie);
  assert.deepEqual(await status(enrolledCookie), { available: true, enabled: true });

  const challenge = await passwordSignIn(owner.email, owner.password, true);
  await reject("verify-totp", () => ({ code: totp.code() }), undefined, 401);
  await (await request(`${twoFactorPath}/verify-totp`, post(() => ({ code: totp.code() }), challenge, "https://other.example.test"), 403)).body?.cancel();
  await reject("verify-totp", () => ({ code: totp.code(), trustDevice: true }), challenge, 400);
  await reject("verify-totp", () => ({ code: totp.invalidCode() }), challenge);
  const authenticated = await finish("verify-totp", () => ({ code: totp.code() }), challenge, ownerId);
  await reject("verify-totp", () => ({ code: totp.code() }), challenge, 401);
  await reject("verify-totp", () => ({ code: totp.code() }), authenticated);

  const [oneTime, unused] = enrolled.backupCodes;
  const recovery = await passwordSignIn(owner.email, owner.password, true);
  await finish("verify-backup-code", { code: oneTime }, recovery, ownerId);
  const replay = await passwordSignIn(owner.email, owner.password, true);
  await reject("verify-backup-code", { code: oneTime }, replay);
  assert.equal((await session(replay)).user, null);

  await reject("generate-backup-codes", { password: secret() }, authenticated);
  const replacement = await (await factor("generate-backup-codes", { password: owner.password }, authenticated)).json();
  assert.equal(replacement.status, true);
  assert.ok(replacement.backupCodes.length > 1);
  assert.ok(!replacement.backupCodes.some((code) => enrolled.backupCodes.includes(code)));
  await reject("verify-backup-code", { code: unused }, replay);
  await finish("verify-backup-code", { code: replacement.backupCodes[0] }, replay, ownerId);

  const preReset = await passwordSignIn(owner.email, owner.password, true);
  const newPassword = secret();
  const { stdout } = await run(process.execPath, [resetCli, owner.email], {
    env: { PATH: process.env.PATH, DATABASE_URL: database.href, BETTER_AUTH_URL: origin }, timeout: 8000,
  });
  const reset = new URL(stdout.trim());
  assert.equal(reset.origin, origin);
  assert.equal(reset.pathname, "/reset-password");
  await (await request("/api/workspace/password-reset", post({ token: reset.hash.slice(1), password: newPassword }), 204)).body?.cancel();
  assert.equal((await session(authenticated)).user, null);
  assert.equal((await session(memberCookie)).user.email, member.email);
  await reject("verify-totp", () => ({ code: totp.code() }), preReset, 401);
  assert.equal((await session(preReset)).user, null);
  await (await request("/api/auth/sign-in/email", post({ email: owner.email, password: owner.password }), 401)).body?.cancel();
  const postReset = await passwordSignIn(owner.email, newPassword, true);
  const newCookie = await finish("verify-totp", () => ({ code: totp.code() }), postReset, ownerId);
  assert.deepEqual(await status(newCookie), { available: true, enabled: true });

  await reject("disable", { password: owner.password }, newCookie);
  const disable = await factor("disable", { password: newPassword }, newCookie);
  assert.deepEqual(await disable.json(), { status: true });
  assert.deepEqual(await status(cookiesFrom(disable, newCookie)), { available: true, enabled: false });
  await passwordSignIn(owner.email, newPassword);
});
