import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

const originSetting = process.env.ELDSTAD_SIGNUP_TEST_URL;
const setupToken = process.env.ELDSTAD_SIGNUP_TEST_SETUP_TOKEN;
const inboxSetting = process.env.ELDSTAD_SIGNUP_TEST_INBOX_URL;
const databaseSetting = process.env.ELDSTAD_SIGNUP_TEST_DATABASE_URL;
const basePath = "/api/workspace";
const localHosts = ["localhost", "127.0.0.1", "[::1]"];

function loopbackOrigin(setting) {
  const url = new URL(setting);
  assert.match(url.protocol, /^https?:$/);
  assert.ok(localHosts.includes(url.hostname));
  assert.equal(url.href, url.origin + "/");
  return url.origin;
}

test("verified accounts respect workspace policy and shareable invite limits", {
  skip: !(originSetting || setupToken || inboxSetting || databaseSetting) && "Configure a disposable workspace, database, and inbox.",
  timeout: 45_000,
}, async (t) => {
  assert.ok(originSetting && setupToken && inboxSetting && databaseSetting);
  const origin = loopbackOrigin(originSetting);
  const inbox = loopbackOrigin(inboxSetting);
  const database = new URL(databaseSetting);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(localHosts.includes(database.hostname) && database.port);
  const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const namespace = randomUUID();
  const address = (name) => `${name}-${namespace}@example.test`;
  const password = randomBytes(24).toString("hex");

  async function request(path, { method = "GET", body, cookie } = {}, expected = 200) {
    const response = await fetch(origin + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(6_000),
      headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }) },
      body: body && JSON.stringify(body),
    });
    if (expected !== undefined) assert.equal(response.status, expected, `${method} ${path}`);
    return response;
  }
  async function json(path, options, expected) {
    return (await request(path, options, expected)).json();
  }
  async function signIn(email) {
    const response = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  }
  const patchMode = (mode, cookie, expected = 204) =>
    request(basePath + "/joining", { method: "PATCH", body: { mode }, cookie }, expected);
  const createLink = (cookie, maxJoins = 1, expiresInDays = 2, expected = 201) =>
    json(basePath + "/invite-links", { method: "POST", body: { expiresInDays, maxJoins }, cookie }, expected);
  const signup = (email, inviteToken, expected = 202) =>
    request(basePath + "/signup/request", { method: "POST", body: { email, inviteToken } }, expected);
  const finish = (token) => fetch(origin + basePath + "/signup/complete", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token, name: "New teammate", password }),
  });

  async function findVerification(email) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const index = await fetch(inbox + "/api/v1/messages", { signal: AbortSignal.timeout(3_000) });
      assert.equal(index.status, 200);
      const message = (await index.json()).messages.find((item) =>
        item.To.some((entry) => entry.Address === email) && item.Subject === "Verify your email to join Eldstad");
      if (message) {
        const response = await fetch(inbox + "/api/v1/message/" + encodeURIComponent(message.ID), { signal: AbortSignal.timeout(3_000) });
        assert.equal(response.status, 200);
        const { Text } = await response.json();
        const link = new URL(Text.split(/\s+/).find((part) => part.startsWith(origin + "/join#")));
        assert.match(link.hash, /^#eld_verify_[\w-]{43}$/);
        return link.hash.slice(1);
      }
      await wait(75);
    }
    assert.fail("Verification email did not reach the local inbox");
  }

  assert.equal((await json("/api/session")).setupRequired, true);
  const ownerEmail = address("owner");
  await request(basePath + "/setup", {
    method: "POST", body: { token: setupToken, email: ownerEmail, name: "Alex", password, workspaceName: "Eldstad signup review" },
  }, 201);
  const owner = await signIn(ownerEmail);
  const original = await json(basePath + "/joining", { cookie: owner });
  assert.deepEqual(original, { mode: "invite", canChangeMode: true, emailConfigured: true, links: [] });
  assert.equal((await json("/api/session")).openSignup, false);
  await signup(address("blocked"), undefined, 404);

  const memberEmail = address("invited");
  const { url: directInvite } = await json(basePath + "/invites", {
    method: "POST", body: { email: memberEmail }, cookie: owner,
  }, 201);
  await request(basePath + "/join", {
    method: "POST", body: { token: new URL(directInvite).hash.slice(1), name: "Sam", email: memberEmail, password },
  }, 201);
  const member = await signIn(memberEmail);
  await request(basePath + "/joining", { cookie: member }, 403);
  await createLink(member, 1, 2, 403);
  await createLink(owner, 0, 2, 400);
  await createLink(owner, 1, 0, 400);
  const { user: { id: memberId } } = await json("/api/session", { cookie: member });
  await request(basePath + `/members/${memberId}/role`, { method: "PATCH", body: { role: "admin" }, cookie: owner });
  assert.equal((await json(basePath + "/joining", { cookie: member })).canChangeMode, false);
  await patchMode("open", member, 403);

  const { link, url } = await createLink(member);
  const inviteToken = new URL(url).hash.slice(1);
  assert.match(inviteToken, /^eld_link_[\w-]{43}$/);
  assert.equal(link.maxJoins, 1);
  assert.equal(link.joinCount, 0);
  assert.ok(Math.abs(Date.parse(link.expiresAt) - Date.parse(link.createdAt) - 2 * 86_400_000) <= 1_000);
  assert.equal((await finish(inviteToken)).status, 404);
  const raceEmails = [address("first"), address("second")];
  await Promise.all(raceEmails.map((email) => signup(email, inviteToken)));
  const verificationTokens = await Promise.all(raceEmails.map(findVerification));
  const before = await pool.query('select count(*)::int as count from "user" where email = any($1)', [raceEmails]);
  assert.equal(before.rows[0].count, 0);
  const results = await Promise.all(verificationTokens.map(finish));
  assert.deepEqual(results.map((reply) => reply.status).sort(), [201, 404]);
  const winner = results.findIndex((reply) => reply.status === 201);
  assert.deepEqual(await results[winner].json(), { email: raceEmails[winner] });
  assert.equal((await finish(verificationTokens[winner])).status, 404);
  const joined = await signIn(raceEmails[winner]);
  const directory = await json("/api/chat/channels", { cookie: joined });
  assert.equal(directory.workspace.role, "member");
  assert.ok(directory.channels.some((channel) => channel.id === directory.defaultChannelId));
  const listing = await json(basePath + "/joining", { cookie: owner });
  assert.equal(listing.links.find((item) => item.id === link.id).joinCount, 1);
  assert.ok(!JSON.stringify(listing).includes(inviteToken));
  await signup(address("full"), inviteToken, 404);

  const revocable = await createLink(owner);
  const revokedAddress = address("revoked");
  await signup(revokedAddress, new URL(revocable.url).hash.slice(1));
  const revokedToken = await findVerification(revokedAddress);
  await request(basePath + "/invite-links/" + revocable.link.id, { method: "DELETE", cookie: member }, 204);
  assert.equal((await finish(revokedToken)).status, 404);

  const expiring = await createLink(owner);
  const expiringAddress = address("expired");
  const expiringInvite = new URL(expiring.url).hash.slice(1);
  await signup(expiringAddress, expiringInvite);
  const expiringToken = await findVerification(expiringAddress);
  await pool.query("update workspace_invite_links set created_at = clock_timestamp() - interval '3 days', expires_at = clock_timestamp() - interval '1 day' where id = $1", [expiring.link.id]);
  assert.equal((await finish(expiringToken)).status, 404);
  await signup(address("expired-link"), expiringInvite, 404);

  await patchMode("open", owner);
  assert.equal((await json("/api/session")).openSignup, true);
  const interrupted = address("interrupted");
  await signup(interrupted);
  const interruptedToken = await findVerification(interrupted);
  await patchMode("invite", owner);
  assert.equal((await finish(interruptedToken)).status, 404);
  await patchMode("open", owner);
  assert.equal((await finish(interruptedToken)).status, 404);
  const publicEmail = address("public");
  await signup(publicEmail.toUpperCase());
  const publicToken = await findVerification(publicEmail);
  const completed = await finish(publicToken);
  assert.equal(completed.status, 201);
  assert.deepEqual(await completed.json(), { email: publicEmail });
  const verified = await pool.query(`
    select person."emailVerified", membership.role
    from "user" as person join workspace_members as membership on membership.user_id = person.id
    where person.email = $1 and membership.revoked_at is null
  `, [publicEmail]);
  assert.deepEqual(verified.rows, [{ emailVerified: true, role: "member" }]);
  await patchMode("invite", owner);
});
