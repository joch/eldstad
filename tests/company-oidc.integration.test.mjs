import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { get } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { oidcCallbackPath, oidcClientId, oidcIssuer } from "./company-oidc-provider-fixture.mjs";

const databaseSetting = process.env.ELDSTAD_OIDC_TEST_DATABASE_URL;
const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
const serverEntry = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const fixtureEntry = fileURLToPath(new URL("./company-oidc-provider-fixture.mjs", import.meta.url));
const managementPath = "/api/workspace/company-sso";
const policyPath = "/api/workspace/sign-in-policy";
const startPath = "/api/auth/company-sso/start";
const statusPath = "/api/auth/company-sso/status";
const navigation = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
const secret = () => randomBytes(32).toString("base64url");

async function startWorkspace(t, database, setupToken, clientSecret) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-oidc-test-"));
  const app = spawn(process.execPath, ["--import", fixtureEntry, serverEntry], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(),
      ELDSTAD_DEMO: "false", ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads,
      ELDSTAD_OIDC_FIXTURE_SECRET: clientSecret,
      ELDSTAD_GOOGLE_CLIENT_ID: "mixed-methods.apps.googleusercontent.com", ELDSTAD_GOOGLE_CLIENT_SECRET: secret(),
      ELDSTAD_TURNSTILE_SITE_KEY: "test-site", ELDSTAD_TURNSTILE_SECRET_KEY: secret(),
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
  for (const cookie of [...previous.split("; ").filter(Boolean), ...response.headers.getSetCookie()]) {
    const pair = cookie.split(";", 1)[0];
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

// Node fetch overwrites Sec-Fetch-Mode. Use HTTP directly to model a browser navigation back from the IdP.
async function navigate(url, headers) {
  const request = get(url, { headers, signal: AbortSignal.timeout(8_000) });
  const [response] = await once(request, "response");
  const result = new Headers();
  for (const [name, values] of Object.entries(response.headers)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined) result.append(name, value);
    }
  }
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return new Response(Buffer.concat(chunks), { status: response.statusCode, headers: result });
}

test("company OIDC verifies identities and enforces optional and required sign-in policy", {
  skip: !databaseSetting && "Set ELDSTAD_OIDC_TEST_DATABASE_URL to a fresh disposable PostgreSQL database on loopback.",
  timeout: 120_000,
}, async (t) => {
  const database = new URL(databaseSetting);
  assert.match(database.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) && database.port);
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const existing = await pool.query("select tablename from pg_catalog.pg_tables where schemaname = current_schema() limit 1");
  assert.equal(existing.rowCount, 0, "Use a fresh disposable database. The test migrates it and creates accounts.");

  const setupToken = secret();
  const clientSecret = secret();
  const password = secret();
  const name = "Example Company";
  const { origin, logs } = await startWorkspace(t, database, setupToken, clientSecret);
  const operation = (method, body, cookie) => ({ method, body, cookie });
  const post = (body, cookie) => operation("POST", body, cookie);
  const writeStatuses = [200, 204];
  const rejectedStatuses = [400, 401, 403, 404, 409];
  async function request(path, { method = "GET", body, cookie } = {}, expected = 200) {
    const send = () => fetch(origin + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(8_000),
      headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }) },
      body: body && JSON.stringify(body),
    });
    let response = await send();
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("x-retry-after") ?? response.headers.get("retry-after"));
      // Exercising all callbacks can fill the 20 starts per minute allowed by the SSO plugin.
      if (retryAfter > 0 && retryAfter <= (path === startPath ? 60 : 10)) {
        await response.body.cancel();
        await wait(retryAfter * 1_000 + 100);
        response = await send();
      }
    }
    const statuses = Array.isArray(expected) ? expected : [expected];
    if (!statuses.includes(response.status)) {
      assert.fail(`${method} ${path} expected ${statuses.join(" or ")}, received ${response.status}.\n${await response.text()}\n${logs()}`);
    }
    return response;
  }
  async function write(path, options, expected = writeStatuses) {
    const response = await request(path, options, expected);
    await response.body?.cancel();
  }
  const session = async (cookie) => (await request("/api/session", { cookie })).json();
  const management = async (cookie) => {
    const response = await request(managementPath, { cookie });
    const value = await response.text();
    assert.ok(!value.includes(clientSecret), "Management API never returns the client secret");
    return JSON.parse(value);
  };
  const status = async (cookie) => (await request(statusPath, { cookie })).json();
  const policy = async (cookie) => (await request(policyPath, { cookie })).json();
  const originalPolicy = { password: true, passkey: true, google: true, companySso: true };
  const changePolicy = (allowed, cookie, expected = 200) => write(policyPath, operation("PATCH", allowed, cookie), expected);
  async function passwordSignIn(email) {
    const response = await request("/api/auth/sign-in/email", post({ email, password }));
    await response.body.cancel();
    const cookie = cookiesFrom(response);
    assert.ok(cookie);
    return cookie;
  }
  async function start(input, cookie) {
    const response = await request(startPath, post(input, cookie));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const url = new URL((await response.json()).url);
    assert.equal(url.origin, oidcIssuer);
    assert.equal(url.pathname, "/authorize");
    assert.equal(url.searchParams.get("client_id"), oidcClientId);
    assert.equal(url.searchParams.get("redirect_uri"), origin + oidcCallbackPath);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.deepEqual(url.searchParams.get("scope")?.split(" ").sort(), ["email", "openid", "profile"]);
    const state = url.searchParams.get("state");
    const nonce = url.searchParams.get("nonce");
    const challenge = url.searchParams.get("code_challenge");
    assert.ok(state && challenge && nonce);
    const callbackCookies = cookiesFrom(response, cookie);
    assert.notEqual(callbackCookies, cookie ?? "", "OIDC start sends a browser-binding cookie");
    return { callbackCookies, state, nonce, challenge };
  }
  const profile = (email) => ({ sub: randomUUID(), email, name: "Provider Display Name" });
  function callbackUrl(flow, claims, { state = flow.state, invalidSignature = false } = {}) {
    const code = Buffer.from(JSON.stringify({ claims, challenge: flow.challenge, nonce: flow.nonce, invalidSignature })).toString("base64url");
    return origin + oidcCallbackPath + `?${new URLSearchParams({ code, state })}`;
  }
  async function finish(flow, claims, { cookie = flow.callbackCookies, invalidSignature, state } = {}) {
    const response = await navigate(callbackUrl(flow, claims, { invalidSignature, state }), {
      ...navigation, ...(cookie && { Cookie: cookie }),
    });
    assert.ok([302, 303].includes(response.status), `Expected OIDC callback to redirect, received ${response.status}.\n${logs()}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const redirect = new URL(response.headers.get("location"), origin);
    assert.equal(redirect.origin, origin);
    return { redirect, cookie: cookiesFrom(response, cookie) };
  }
  async function fails(flow, claims, options) {
    const result = await finish(flow, claims, options);
    assert.equal(result.redirect.searchParams.get("sso"), "failed");
    return result;
  }

  const owner = { name: "Workspace Owner", email: "owner@example.test", password };
  const ownerIdentity = profile(owner.email);
  await write("/api/workspace/setup", post({ ...owner, token: setupToken, workspaceName: "OIDC review" }), 201);
  const ownerCookie = await passwordSignIn(owner.email);
  const ownerId = (await session(ownerCookie)).user.id;
  async function inviteEmail(email, cookie = ownerCookie) {
    const result = await (await request("/api/workspace/invites", post({ email }, cookie), 201)).json();
    return new URL(result.url).hash.slice(1);
  }
  async function addPasswordMember(email, name) {
    const token = await inviteEmail(email);
    await write("/api/workspace/join", post({ token, name, email, password }), 201);
    const cookie = await passwordSignIn(email);
    return { cookie, user: (await session(cookie)).user };
  }
  const member = await addPasswordMember("colleague@example.test", "Workspace Colleague");
  const memberIdentity = profile(member.user.email);
  const emergency = await addPasswordMember("emergency@example.test", "Emergency Owner");
  await write(`/api/workspace/members/${emergency.user.id}/role`, operation("PATCH", { role: "owner" }, ownerCookie));

  await write(policyPath, {}, 401);
  await write(policyPath, { cookie: member.cookie }, 403);
  await changePolicy(originalPolicy, member.cookie, 403);
  assert.deepEqual(await policy(ownerCookie), {
    allowed: originalPolicy, available: { password: true, passkey: false, google: true, companySso: false }, required: false,
  });
  await changePolicy({ password: false, passkey: false, google: false, companySso: false }, ownerCookie, 409);
  await changePolicy({ ...originalPolicy, password: false }, ownerCookie, 409);
  assert.equal((await session()).passwordSignIn, true);

  assert.equal((await session()).companySso, undefined);
  const configuration = { name, issuer: oidcIssuer, clientId: oidcClientId, clientSecret };
  await write(managementPath, { cookie: member.cookie }, 403);
  await write(managementPath, operation("PUT", configuration, member.cookie), 403);
  await write(managementPath, operation("PUT", { ...configuration, issuer: "https://127.0.0.1" }, ownerCookie), rejectedStatuses);
  await write(managementPath, operation("PUT", configuration, ownerCookie));
  const stored = await pool.query("select client_secret from workspace_company_oidc");
  assert.equal(stored.rowCount, 1);
  assert.ok(stored.rows[0].client_secret && !stored.rows[0].client_secret.includes(clientSecret), "Client secret is not stored in plaintext");
  const initial = await management(ownerCookie);
  assert.equal(initial.callbackUrl, origin + oidcCallbackPath);
  assert.equal(new URL(initial.provider.issuer).href, new URL(oidcIssuer).href);
  for (const [field, value] of Object.entries({ name, clientId: oidcClientId, hasClientSecret: true, tested: false, required: false })) {
    assert.equal(initial.provider[field], value, field);
  }
  assert.equal((await session()).companySso, undefined);
  await write(startPath, post({ intent: "signin" }), rejectedStatuses);
  const required = (cookie, emergencyOwnerId) => operation("PATCH", { required: true, emergencyOwnerId }, cookie);
  await write(managementPath, required(ownerCookie, emergency.user.id), rejectedStatuses);

  const testFlow = await start({ intent: "test" }, ownerCookie);
  const tested = await finish(testFlow, ownerIdentity);
  assert.equal(tested.redirect.searchParams.get("sso"), "tested");
  assert.equal(tested.redirect.searchParams.get("settings"), "signin");
  assert.equal((await session(tested.cookie)).user.id, ownerId);
  assert.equal((await management(ownerCookie)).provider.tested, true);
  const mixed = await session();
  assert.deepEqual(mixed.companySso, { name, required: false });
  assert.equal(mixed.googleSignIn, true);
  assert.equal(mixed.passwordSignIn, true);
  assert.equal((await policy(ownerCookie)).available.companySso, true);
  await changePolicy({ ...originalPolicy, password: false }, ownerCookie, 409);
  assert.equal((await status(ownerCookie)).linked, true);
  assert.equal((await status(member.cookie)).linked, false);
  await write(managementPath, required(ownerCookie, emergency.user.id), rejectedStatuses);

  const unlinked = await fails(await start({ intent: "signin" }), memberIdentity);
  assert.equal((await session(unlinked.cookie)).user, null, "SSO cannot silently link a password account by email");
  const detachedLink = await start({ intent: "link" }, member.cookie);
  const stateOnly = detachedLink.callbackCookies.split("; ").filter((cookie) => !member.cookie.split("; ").includes(cookie)).join("; ");
  const unsignedLink = await fails(detachedLink, memberIdentity, { cookie: stateOnly });
  assert.equal((await session(unsignedLink.cookie)).user, null);
  assert.equal((await status(member.cookie)).linked, false, "An OIDC callback must still have its original signed-in linking session");
  const failedLink = await fails(await start({ intent: "link" }, member.cookie), ownerIdentity);
  assert.equal((await session(failedLink.cookie)).user.id, member.user.id);
  assert.equal((await status(member.cookie)).linked, false);
  const linked = await finish(await start({ intent: "link" }, member.cookie), memberIdentity);
  assert.equal(linked.redirect.searchParams.get("sso"), "linked");
  assert.equal(linked.redirect.searchParams.get("settings"), "security");
  assert.equal((await status(member.cookie)).linked, true);
  assert.equal((await session(await passwordSignIn(member.user.email))).user.id, member.user.id);
  await write(managementPath, required(ownerCookie, member.user.id), rejectedStatuses);

  const blockedFlow = await start({ intent: "signin" });
  const blockedCallback = await navigate(callbackUrl(blockedFlow, memberIdentity), {
    ...navigation, "Sec-Fetch-Mode": "cors", Cookie: blockedFlow.callbackCookies,
  });
  assert.equal(blockedCallback.status, 403);
  await blockedCallback.body.cancel();
  const missing = await fails(blockedFlow, memberIdentity, { cookie: "" });
  assert.equal((await session(missing.cookie)).user, null);
  const withoutCompany = { ...originalPolicy, companySso: false };
  await changePolicy(withoutCompany, ownerCookie);
  assert.deepEqual((await policy(ownerCookie)).allowed, withoutCompany);
  assert.equal((await policy(ownerCookie)).available.companySso, true);
  assert.equal((await session()).companySso, undefined);
  await write(startPath, post({ intent: "signin" }), rejectedStatuses);
  const disabledCompanyCallback = await fails(blockedFlow, memberIdentity);
  assert.equal((await session(disabledCompanyCallback.cookie)).user, null);
  await changePolicy(originalPolicy, ownerCookie);
  for (const check of [
    { claims: memberIdentity, options: { state: randomUUID() } },
    { claims: { ...memberIdentity, nonce: "different-nonce" } },
    { claims: { ...memberIdentity, iss: "https://other-issuer.example.test" } },
    { claims: memberIdentity, options: { invalidSignature: true } },
  ]) {
    const result = await fails(await start({ intent: "signin" }), check.claims, check.options);
    assert.equal((await session(result.cookie)).user, null);
  }

  const channel = "/channels/29ee8238-46e8-4e0c-ab31-9afea30a0dce";
  const signInFlow = await start({ intent: "signin", returnTo: channel });
  const memberSso = await finish(signInFlow, memberIdentity);
  assert.equal(memberSso.redirect.pathname, channel);
  assert.deepEqual((await session(memberSso.cookie)).user, member.user);
  const replay = await fails(signInFlow, memberIdentity);
  assert.equal((await session(replay.cookie)).user, null);

  assert.equal((await management(ownerCookie)).canRequire, true);
  const ownerSso = await finish(await start({ intent: "signin" }), ownerIdentity);
  await write(managementPath, required(ownerSso.cookie, emergency.user.id));
  assert.deepEqual((await session()).companySso, { name, required: true });
  assert.equal((await session()).googleSignIn, false);
  await write("/api/auth/google/start", post({ intent: "signin" }), rejectedStatuses);
  assert.equal((await policy(ownerSso.cookie)).required, true);
  await changePolicy(withoutCompany, ownerSso.cookie, 409);
  assert.equal((await management(ownerSso.cookie)).provider.emergencyOwnerId, emergency.user.id);
  await write(`/api/workspace/members/${emergency.user.id}/role`, operation("PATCH", { role: "admin" }, ownerSso.cookie), 409);
  assert.equal((await session(member.cookie)).user, null, "Required SSO ends old password sessions");
  assert.equal((await session(memberSso.cookie)).user.id, member.user.id);
  const passwordRejected = await request("/api/auth/sign-in/email", post({ email: member.user.email, password }), rejectedStatuses);
  assert.equal((await session(cookiesFrom(passwordRejected))).user, null);
  await passwordRejected.body.cancel();
  const emergencyCookie = await passwordSignIn(emergency.user.email);
  assert.equal((await session(emergencyCookie)).user.id, emergency.user.id);

  await write(startPath, post({ intent: "join" }), rejectedStatuses);
  await write("/api/workspace/joining", operation("PATCH", { mode: "domains", allowedDomains: ["team.test"] }, ownerSso.cookie), 204);
  assert.equal((await session()).openSignup, true);
  const joinPath = "/api/auth/provider-join";
  const firstTime = profile("verified@team.test");
  const pending = await finish(await start({ intent: "signin", returnTo: channel }), firstTime);
  assert.equal(pending.redirect.searchParams.get("providerJoin"), "company");
  assert.equal((await session(pending.cookie)).user, null);
  const { confirmationId, ...preview } = await (await request(joinPath, { cookie: pending.cookie })).json();
  assert.deepEqual(preview, { provider: "company", providerName: name, workspaceName: "OIDC review",
    email: firstTime.email, name: firstTime.name });
  await write(joinPath, post({ confirmationId }, pending.cookie), 403);
  await write(joinPath, post({ confirmationId, challengeToken: "invalid" }, pending.cookie), 403);
  assert.equal((await pool.query('select id from "user" where email = $1', [firstTime.email])).rowCount, 0);
  const confirmed = await request(joinPath, post({ confirmationId, challengeToken: "verified-company" }, pending.cookie));
  assert.deepEqual(await confirmed.json(), { url: channel });
  assert.equal((await session(cookiesFrom(confirmed))).user.email, firstTime.email, "Required SSO accepts the confirmed company session");

  const unapprovedCompanyAccount = await finish(await start({ intent: "join", challengeToken: "verified-domain" }), {
    ...profile("new-member@sub.team.test"), email_verified: true,
  });
  assert.equal(unapprovedCompanyAccount.redirect.pathname, "/signup");
  assert.equal(unapprovedCompanyAccount.redirect.searchParams.get("sso"), "domain_not_allowed");
  assert.equal((await session(unapprovedCompanyAccount.cookie)).user, null);
  const newIdentity = profile("invited@example.test");
  const inviteToken = await inviteEmail(newIdentity.email, ownerSso.cookie);
  await write("/api/workspace/join", post({ token: inviteToken, name: "Invited", email: newIdentity.email, password }), rejectedStatuses);
  const wrongInvite = await fails(await start({ intent: "join", token: inviteToken }), profile("wrong@example.test"));
  assert.equal(wrongInvite.redirect.hash, `#${inviteToken}`);
  assert.equal((await session(wrongInvite.cookie)).user, null);
  const invited = await finish(await start({ intent: "join", token: inviteToken }), newIdentity);
  const invitedUser = (await session(invited.cookie)).user;
  assert.equal(invitedUser.email, newIdentity.email);
  const redeemedInvite = await pool.query("select accepted_by, secret_digest from workspace_invites where email = $1", [newIdentity.email]);
  assert.deepEqual(redeemedInvite.rows, [{ accepted_by: invitedUser.id, secret_digest: null }]);

  await write(managementPath, operation("PATCH", { required: false }, emergencyCookie));
  assert.deepEqual((await session()).companySso, { name, required: false });
  const survivingPasswordSession = await passwordSignIn(member.user.email);
  assert.equal((await session(survivingPasswordSession)).user.id, member.user.id);

  await write(managementPath, { method: "DELETE", cookie: ownerSso.cookie }, 409);
  const stale = await finish(await start({ intent: "signin" }), profile("rotated@team.test"));
  const stalePreview = await (await request(joinPath, { cookie: stale.cookie })).json();
  assert.ok(stalePreview.confirmationId);
  await write(managementPath, operation("PUT", configuration, ownerSso.cookie));
  assert.equal((await management(ownerSso.cookie)).provider.tested, false);
  assert.equal((await session()).companySso, undefined);
  assert.equal((await session(invited.cookie)).user.email, newIdentity.email, "Rotating a secret preserves existing company sessions");
  const retested = await finish(await start({ intent: "test" }, ownerSso.cookie), ownerIdentity);
  assert.equal(retested.redirect.searchParams.get("sso"), "tested");
  assert.deepEqual((await session()).companySso, { name, required: false });

  await write(joinPath, post({ confirmationId: stalePreview.confirmationId, challengeToken: "verified-stale" }, stale.cookie), 403);
  assert.equal((await pool.query('select id from "user" where email = $1', [stalePreview.email])).rowCount, 0);
  const accounts = await pool.query('select "accessToken", "refreshToken", "idToken" from account where "providerId" <> \'credential\'');
  assert.equal(accounts.rowCount, 4, "Only explicit links and admitted members persist a company identity");
  for (const row of accounts.rows) assert.deepEqual(Object.values(row), [null, null, null]);

  const emergencyIdentity = profile(emergency.user.email);
  const emergencyLink = await finish(await start({ intent: "link" }, emergencyCookie), emergencyIdentity);
  assert.equal(emergencyLink.redirect.searchParams.get("sso"), "linked");
  const pendingInviteEmail = "optional-policy-invite@example.test";
  const pendingInvite = await inviteEmail(pendingInviteEmail, ownerSso.cookie);
  const companyOnly = { password: false, passkey: false, google: false, companySso: true };
  await changePolicy(companyOnly, ownerSso.cookie);
  assert.deepEqual((await policy(ownerSso.cookie)).allowed, companyOnly);
  assert.equal((await policy(ownerSso.cookie)).required, false);
  const publicPolicy = await session();
  assert.equal(publicPolicy.passwordSignIn, false);
  assert.equal(publicPolicy.emailSignup, false);
  assert.equal(publicPolicy.passwordResetByEmail, false);
  assert.deepEqual(publicPolicy.companySso, { name, required: false });
  assert.equal((await session(survivingPasswordSession)).user.id, member.user.id, "Changing allowed methods leaves active sessions signed in");
  const disabledPassword = await request("/api/auth/sign-in/email", post({ email: member.user.email, password }), rejectedStatuses);
  assert.equal((await session(cookiesFrom(disabledPassword))).user, null);
  await disabledPassword.body.cancel();
  await write("/api/workspace/join", post({ token: pendingInvite, name: "Pending", email: pendingInviteEmail, password }), rejectedStatuses);
  await changePolicy(withoutCompany, ownerSso.cookie, 409);

  await write(managementPath, required(ownerSso.cookie, emergency.user.id));
  const emergencyBypass = await passwordSignIn(emergency.user.email);
  assert.equal((await session(emergencyBypass)).user.id, emergency.user.id, "Required SSO keeps emergency owner access even when the optional policy disabled passwords");
});
