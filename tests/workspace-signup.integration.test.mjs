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
  const address = (name, domain = "example.test") => `${name}-${namespace}@${domain}`;
  const password = randomBytes(24).toString("hex");

  async function request(path, { method = "GET", body, cookie, retry = false } = {}, expected = 200) {
    const send = () => fetch(origin + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(6_000),
      headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }) },
      body: body && JSON.stringify(body),
    });
    let response = await send();
    if (retry && response.status === 429) {
      const seconds = Number(response.headers.get("x-retry-after"));
      assert.ok(seconds > 0 && seconds <= 10);
      await response.body.cancel();
      await wait(seconds * 1_000 + 100);
      response = await send();
    }
    if (expected !== undefined) assert.equal(response.status, expected, `${method} ${path}`);
    return response;
  }
  async function json(path, options, expected) {
    return (await request(path, options, expected)).json();
  }
  async function signIn(email) {
    const response = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password }, retry: true });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  }
  const patchMode = (mode, cookie, expected = 204, allowedDomains) =>
    request(basePath + "/joining", { method: "PATCH", body: { mode, allowedDomains }, cookie }, expected);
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
  const { joinAnnouncements, ...joiningPolicy } = original;
  assert.deepEqual(joiningPolicy, { mode: "invite", canChangeMode: true, emailConfigured: true, links: [] });
  assert.equal(joinAnnouncements.channelId, null);
  assert.ok(joinAnnouncements.channels.length > 0);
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
  await request(basePath + "/join-announcements", {
    method: "PATCH", cookie: owner, body: { channelId: directory.defaultChannelId },
  }, 204);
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
  const { messages } = await json(`/api/chat?channelId=${directory.defaultChannelId}`, { cookie: owner });
  assert.deepEqual(messages.filter(({ author }) => author.kind === "system").map(({ body }) => body),
    ["New teammate joined the workspace."]);

  await patchMode("domains", member, 403, ["team.test"]);
  await patchMode("domains", owner, 400, []);
  await patchMode("domains", owner, 400, ["*.team.test"]);
  await patchMode("domains", owner, 400, ["person@team.test"]);
  assert.equal((await json(basePath + "/joining", { cookie: owner })).mode, "open");
  await patchMode("domains", owner, 204, ["Team.Test", "Partners.Test"]);
  const restricted = await json(basePath + "/joining", { cookie: owner });
  assert.equal(restricted.mode, "domains");
  assert.deepEqual([...restricted.allowedDomains].sort(), ["partners.test", "team.test"]);
  assert.equal((await json("/api/session")).openSignup, true);

  const restrictedLink = await createLink(owner);
  const restrictedInvite = new URL(restrictedLink.url).hash.slice(1);
  const blockedDirect = [address("external"), address("subdomain", "dept.team.test"), address("lookalike", "team.test.example")];
  const blockedShareable = address("shareable-external");
  for (const email of blockedDirect) await signup(email, undefined, 403);
  await signup(blockedShareable, restrictedInvite, 403);
  const allowedEmail = address("approved", "partners.test");
  await signup(allowedEmail.toUpperCase());
  const allowedAccount = await finish(await findVerification(allowedEmail));
  assert.equal(allowedAccount.status, 201);
  assert.deepEqual(await allowedAccount.json(), { email: allowedEmail });
  const allowedLinkEmail = address("approved-link", "team.test");
  await signup(allowedLinkEmail, restrictedInvite);
  assert.equal((await finish(await findVerification(allowedLinkEmail))).status, 201);
  const blockedEmails = [...blockedDirect, blockedShareable];
  const blockedVerification = await pool.query("select email from workspace_signup_verifications where email = any($1)", [blockedEmails]);
  assert.equal(blockedVerification.rowCount, 0);
  const inboxMessages = await fetch(inbox + "/api/v1/messages", { signal: AbortSignal.timeout(3_000) });
  assert.equal(inboxMessages.status, 200);
  assert.ok(!(await inboxMessages.json()).messages.some((item) => item.To.some(({ Address }) => blockedEmails.includes(Address))),
    "Rejected domains never receive verification email");

  const removed = address("pending-domain-removal", "team.test");
  await signup(removed);
  const removedToken = await findVerification(removed);
  await patchMode("domains", owner, 204, ["partners.test"]);
  assert.ok([403, 404].includes((await finish(removedToken)).status), "Completion rechecks the current domain allowlist");
  assert.equal((await pool.query('select email from "user" where email = $1', [removed])).rowCount, 0);
  const existing = await signIn(ownerEmail);
  assert.equal((await json("/api/session", { cookie: existing })).user.email, ownerEmail);

  const guest = address("email-invited-guest");
  const { url: guestInvite } = await json(basePath + "/invites", { method: "POST", body: { email: guest }, cookie: owner }, 201);
  await request(basePath + "/join", {
    method: "POST", body: { token: new URL(guestInvite).hash.slice(1), name: "Guest", email: guest, password },
  }, 201);
  assert.equal((await json("/api/session", { cookie: await signIn(guest) })).user.email, guest);
  await patchMode("invite", owner);
});
