import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../apps/server/dist/reset-password.js", import.meta.url));
const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
const url = process.env.ELDSTAD_PASSWORD_RESET_TEST_URL;
const databaseUrl = process.env.ELDSTAD_PASSWORD_RESET_TEST_DATABASE_URL;
const setupToken = process.env.ELDSTAD_PASSWORD_RESET_TEST_SETUP_TOKEN;
const inboxUrl = process.env.ELDSTAD_PASSWORD_RESET_TEST_INBOX_URL;
const resetPath = "/api/workspace/password-reset";
const secret = () => randomBytes(32).toString("base64url");
const loopback = ["localhost", "127.0.0.1", "[::1]"];

test("the operator can recover an account with an expiring, single-use link", {
  skip: !(url || databaseUrl || setupToken || inboxUrl) && "Configure a disposable loopback workspace and database.",
  timeout: 40_000,
}, async (t) => {
  assert.ok(url && databaseUrl && setupToken, "all password reset test variables are required");
  const origin = new URL(url);
  assert.match(origin.protocol, /^https?:$/);
  assert.ok(loopback.includes(origin.hostname));
  assert.equal(origin.href, `${origin.origin}/`);
  const database = new URL(databaseUrl);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(loopback.includes(database.hostname));
  assert.ok(database.port, "use an explicitly published port for the disposable database");
  const inbox = inboxUrl && new URL(inboxUrl);
  if (inbox) {
    assert.match(inbox.protocol, /^https?:$/);
    assert.ok(loopback.includes(inbox.hostname));
    assert.equal(inbox.href, `${inbox.origin}/`);
  }

  const request = (path, { method = "GET", body, cookie, from = origin.origin } = {}) =>
    fetch(new URL(path, origin), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: { Origin: from, ...(body && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }) },
      body: body && JSON.stringify(body),
    });
  const reset = (token, password, from) => request(resetPath, { method: "POST", body: { token, password }, from });
  const emailReset = (email) => request(`${resetPath}/request`, { method: "POST", body: { email } });
  const session = async (cookie) => (await request("/api/session", { cookie })).json();
  const issue = (email) => run(process.execPath, [cli, email], {
    env: { ...process.env, DATABASE_URL: databaseUrl, BETTER_AUTH_URL: origin.origin, ELDSTAD_DEMO: "false" },
    timeout: 8_000,
  });
  async function recoveryToken(email) {
    const { stdout, stderr } = await issue(email);
    assert.equal(stderr, "");
    const link = new URL(stdout.trim());
    assert.equal(link.origin, origin.origin);
    assert.equal(link.pathname, "/reset-password");
    assert.equal(link.search, "");
    assert.match(link.hash, /^#[A-Za-z0-9_-]{43}$/);
    return link.hash.slice(1);
  }
  async function signIn(email, password, expected = 200) {
    const options = { method: "POST", body: { email, password } };
    let response = await request("/api/auth/sign-in/email", options);
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("x-retry-after"));
      assert.ok(retryAfter > 0 && retryAfter <= 10);
      await response.body?.cancel();
      await wait(retryAfter * 1_000 + 100);
      response = await request("/api/auth/sign-in/email", options);
    }
    assert.equal(response.status, expected);
    await response.body?.cancel();
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    if (expected === 200) assert.ok(cookie, "sign-in issued a session");
    return cookie;
  }

  const initial = await session();
  assert.equal(initial.demo, false);
  assert.equal(initial.setupRequired, true, "use a fresh, disposable workspace");
  assert.equal(initial.passwordResetByEmail, Boolean(inbox));
  if (!inbox) assert.equal((await emailReset("unknown@example.test")).status, 404);
  const randomResponse = await reset(secret(), secret());
  assert.equal(randomResponse.status, 400);
  assert.equal(randomResponse.headers.get("cache-control"), "no-store");
  const unavailable = await randomResponse.json();

  const owner = { name: "Recovery owner", email: "recovery-owner@example.test", password: secret() };
  const member = { name: "Recovery member", email: "recovery-member@example.test", password: secret() };
  assert.equal((await request("/api/workspace/setup", {
    method: "POST", body: { ...owner, workspaceName: "Recovery test", token: setupToken },
  })).status, 201);
  const ownerCookie = await signIn(owner.email, owner.password);
  const ownerId = (await session(ownerCookie)).user.id;
  const invite = await request("/api/workspace/invites", { method: "POST", body: { email: member.email }, cookie: ownerCookie });
  assert.equal(invite.status, 201);
  const invitation = new URL((await invite.json()).url).hash.slice(1);
  assert.equal((await request("/api/workspace/join", {
    method: "POST", body: { ...member, token: invitation },
  })).status, 201);
  const memberCookie = await signIn(member.email, member.password);
  const memberId = (await session(memberCookie)).user.id;
  await assert.rejects(issue("nonexistent@example.test"), { code: 1 });

  const expired = await recoveryToken(owner.email.toUpperCase());
  const pool = new Pool({ connectionString: databaseUrl });
  t.after(() => pool.end());
  const row = await pool.query(
    "update password_resets set expires_at = now() where user_id = $1 and source = 'operator' returning secret_digest",
    [ownerId],
  );
  assert.equal(row.rowCount, 1);
  assert.notEqual(row.rows[0].secret_digest, expired);
  const expiredResponse = await reset(expired, secret());
  assert.equal(expiredResponse.status, 400);
  assert.deepEqual(await expiredResponse.json(), unavailable);

  const replaced = await recoveryToken(owner.email);
  const current = await recoveryToken(owner.email);
  const replacedResponse = await reset(replaced, secret());
  assert.equal(replacedResponse.status, 400);
  assert.deepEqual(await replacedResponse.json(), unavailable);
  assert.equal((await reset(current, secret(), "https://example.test")).status, 403);
  assert.equal((await reset(current, "too-short")).status, 400);
  assert.equal((await session(ownerCookie)).user.id, ownerId, "issuing a link leaves the existing session active");

  const passwords = [secret(), secret()];
  const attempts = await Promise.all(passwords.map((password) => reset(current, password)));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [204, 400]);
  assert.deepEqual(await attempts.find(({ status }) => status === 400).json(), unavailable);
  const replay = await reset(current, secret());
  assert.equal(replay.status, 400);
  assert.deepEqual(await replay.json(), unavailable);
  assert.equal((await session(ownerCookie)).user, null, "reset revoked the old owner session");
  assert.equal((await session(memberCookie)).user.id, memberId, "the other member remained signed in");
  await signIn(owner.email, owner.password, 401);
  const newCookie = await signIn(owner.email, passwords[attempts.findIndex(({ status }) => status === 204)]);
  assert.equal((await session(newCookie)).user.id, ownerId, "the new password signs in as the same owner");

  const pending = await recoveryToken(member.email);
  assert.equal((await request(`/api/workspace/members/${memberId}`, { method: "DELETE", cookie: newCookie })).status, 204);
  const revokedResponse = await reset(pending, secret());
  assert.equal(revokedResponse.status, 400);
  assert.deepEqual(await revokedResponse.json(), unavailable);
  await assert.rejects(issue(member.email), { code: 1 });

  const raceToken = await recoveryToken(owner.email);
  const racePassword = secret();
  const blocker = await pool.connect();
  let inflight;
  try {
    // Pause sign-in after it verifies the old password, but before it can insert a session.
    await blocker.query(`
      create function recovery_test_pause_sign_in() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock(45082, 1);
        return new;
      end;
      $$;
      create trigger recovery_test_pause_sign_in before insert on "session"
        for each row execute function recovery_test_pause_sign_in();
      select pg_advisory_lock(45082, 1)
    `);
    inflight = request("/api/auth/sign-in/email", { method: "POST", body: {
      email: owner.email, password: passwords[attempts.findIndex(({ status }) => status === 204)],
    } });
    void inflight.catch(() => {});
    let blocked = false;
    for (let attempt = 0; attempt < 50 && !blocked; attempt++) {
      const { rows: [{ pending }] } = await pool.query(`
        select exists (select 1 from pg_locks
          where locktype = 'advisory' and classid = 45082 and objid = 1 and not granted) as pending
      `);
      blocked = pending;
      if (!blocked) await wait(50);
    }
    assert.ok(blocked, "the sign-in verified the password and is waiting to insert its session");
    assert.equal((await reset(raceToken, racePassword)).status, 204);
  } finally {
    await blocker.query("select pg_advisory_unlock(45082, 1)");
    blocker.release();
    await pool.query('drop trigger recovery_test_pause_sign_in on "session"; drop function recovery_test_pause_sign_in()');
  }
  const raced = await inflight;
  assert.equal(raced.status, 401);
  assert.deepEqual(raced.headers.getSetCookie(), []);
  assert.equal((await session(newCookie)).user, null);
  const racedSessions = await pool.query('select id from "session" where "userId" = $1', [ownerId]);
  assert.equal(racedSessions.rowCount, 0);

  if (inbox) {
    async function inboxJson(path) {
      const response = await fetch(new URL(path, inbox), { redirect: "error", signal: AbortSignal.timeout(3_000) });
      assert.equal(response.status, 200);
      return response.json();
    }
    const operatorToken = await recoveryToken(owner.email);
    const addresses = [owner.email.toUpperCase(), owner.email, member.email, "unknown@example.test"];
    const replies = await Promise.all(addresses.map(emailReset));
    for (const response of replies) {
      assert.equal(response.status, 202);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "");
    }
    let mail;
    for (let attempt = 0; attempt < 50 && !mail; attempt++) {
      const { messages } = await inboxJson("/api/v1/messages");
      assert.ok(messages.length <= 1, "only the active account receives one email");
      [mail] = messages;
      if (!mail) await wait(100);
    }
    assert.ok(mail, "SMTP delivered the recovery email");
    assert.deepEqual(mail.To.map(({ Address }) => Address), [owner.email]);
    assert.match(mail.Subject, /reset/i);
    const { Text } = await inboxJson(`/api/v1/message/${encodeURIComponent(mail.ID)}`);
    const link = new URL(Text.match(/https?:\/\/[^\s]+\/reset-password#[A-Za-z0-9_-]{43}/)?.[0]);
    assert.equal(link.origin, origin.origin);
    const emailToken = link.hash.slice(1);
    const pending = await pool.query("select source from password_resets where user_id = $1 order by source", [ownerId]);
    assert.deepEqual(pending.rows.map(({ source }) => source), ["email", "operator"],
      "requesting email does not invalidate the operator link");
    const nextPassword = secret();
    assert.equal((await reset(emailToken, nextPassword)).status, 204);
    assert.equal((await reset(emailToken, secret())).status, 400);
    assert.equal((await reset(operatorToken, secret())).status, 400);
    await signIn(owner.email, nextPassword);
    assert.equal((await inboxJson("/api/v1/messages")).total, 1);
  }
});
