import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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

const databaseSetting = process.env.ELDSTAD_GOOGLE_TEST_DATABASE_URL;
const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
const serverEntry = fileURLToPath(new URL("../apps/server/dist/index.js", import.meta.url));
const fixtureEntry = fileURLToPath(new URL("./google-provider-fixture.mjs", import.meta.url));
const startPath = "/api/auth/google/start";
const statusPath = "/api/auth/google/status";
const clientId = "eldstad-google-test.apps.googleusercontent.com";
const googleNavigation = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
const secret = () => randomBytes(32).toString("base64url");

async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startWorkspace(t, database, setupToken) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const uploads = await mkdtemp(join(tmpdir(), "eldstad-google-test-"));
  const app = spawn(process.execPath, ["--import", fixtureEntry, serverEntry], {
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
      DATABASE_URL: database.href, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret(),
      ELDSTAD_DEMO: "false", ELDSTAD_SETUP_TOKEN: setupToken, ELDSTAD_UPLOAD_DIR: uploads,
      ELDSTAD_GOOGLE_CLIENT_ID: clientId, ELDSTAD_GOOGLE_CLIENT_SECRET: secret(),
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
    if (health?.ok) {
      await health.body.cancel();
      return { origin, logs: () => logs };
    }
    await health?.body.cancel();
    await wait(100);
  }
  assert.fail(`Disposable Eldstad server failed to start.\n${logs}`);
}

function cookiesFrom(response, ...previous) {
  const jar = new Map();
  for (const cookie of [...previous.flatMap((value) => value?.split("; ") ?? []), ...response.headers.getSetCookie()]) {
    const pair = cookie.split(";", 1)[0];
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

// Node fetch replaces Sec-Fetch-Mode with "cors". Use HTTP directly to model a browser navigation.
async function callbackRequest(url, headers) {
  const request = get(url, { headers, signal: AbortSignal.timeout(8_000) });
  const [response] = await once(request, "response");
  const responseHeaders = new Headers();
  for (const [name, values] of Object.entries(response.headers)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined) responseHeaders.append(name, value);
    }
  }
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return new Response(Buffer.concat(chunks), { status: response.statusCode, headers: responseHeaders });
}

test("Google OAuth signs in linked members and enforces workspace signup and invite rules", {
  skip: !databaseSetting && "Set ELDSTAD_GOOGLE_TEST_DATABASE_URL to a fresh disposable PostgreSQL database on loopback.",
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
  const password = secret();
  const { origin, logs } = await startWorkspace(t, database, setupToken);
  const post = (body, cookie) => ({ method: "POST", body, cookie });
  async function request(path, { method = "GET", body, cookie, retry = false } = {}, expected) {
    const send = () => fetch(origin + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(8_000),
      headers: { Origin: origin,
        ...(body && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }) },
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
    if (expected !== undefined && response.status !== expected) {
      assert.fail(`${method} ${path.split("?", 1)[0]} expected ${expected}, received ${response.status}.\n${await response.text()}\n${logs()}`);
    }
    return response;
  }
  const session = async (cookie) => (await request("/api/session", { cookie }, 200)).json();
  const status = async (cookie) => (await request(statusPath, { cookie }, 200)).json();
  const mode = (value, cookie, allowedDomains) => request("/api/workspace/joining", {
    method: "PATCH", body: { mode: value, allowedDomains }, cookie,
  }, 204);
  async function start(body, cookie) {
    const response = await request(startPath, { ...post(body, cookie), retry: true }, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const consent = new URL((await response.json()).url);
    assert.equal(consent.origin, "https://accounts.google.com");
    assert.equal(consent.searchParams.get("client_id"), clientId);
    assert.equal(consent.searchParams.get("redirect_uri"), `${origin}/api/auth/callback/google`);
    assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
    const state = consent.searchParams.get("state");
    const challenge = consent.searchParams.get("code_challenge");
    assert.ok(state && challenge);
    const callback = (claims) => {
      const code = Buffer.from(JSON.stringify({ claims, challenge, nonce: consent.searchParams.get("nonce") })).toString("base64url");
      return `/api/auth/callback/google?${new URLSearchParams({ code, state })}`;
    };
    const callbackCookies = cookiesFrom(response, cookie);
    assert.notEqual(callbackCookies, cookie ?? "", "OAuth start sets a state cookie");
    return { callback, cookie: callbackCookies };
  }
  async function finish(flow, profile, cookie = flow.cookie) {
    const response = await callbackRequest(origin + flow.callback(profile), {
      ...googleNavigation, ...(cookie && { Cookie: cookie }),
    });
    assert.equal(response.status, 302, `Google callback failed.\n${logs()}`);
    const redirect = new URL(response.headers.get("location"), origin);
    assert.equal(redirect.origin, origin);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { redirect, cookie: cookiesFrom(response, cookie) };
  }
  const checkError = (reply, expected) => {
    const error = reply.redirect.searchParams.get("googleError");
    assert.ok(error, "expected a safe Google error on the return page");
    if (expected) assert.equal(error, expected);
  };
  const profile = (email, extra) => ({ sub: randomUUID(), email, ...extra });

  const initial = await session();
  assert.equal(initial.setupRequired, true);
  assert.equal(initial.googleSignIn, false);
  const owner = { email: "oauth-owner@gmail.com", name: "Workspace Owner", password };
  const ownerGoogle = profile(owner.email);
  await request("/api/workspace/setup", post({ ...owner, token: setupToken, workspaceName: "Google test" }), 201);
  const ownerCookie = cookiesFrom(await request("/api/auth/sign-in/email", post({ email: owner.email, password }), 200));
  const ownerId = (await session(ownerCookie)).user.id;
  const available = await session();
  assert.equal(available.googleSignIn, true);
  assert.equal(available.emailSignup, false);
  assert.equal(available.openSignup, false);
  assert.deepEqual(await status(ownerCookie), { available: true, linked: false });
  const blockedJoin = await request(startPath, post({ intent: "join" }));
  assert.ok(blockedJoin.status >= 400 && blockedJoin.status < 500);
  await request("/api/auth/sign-in/social", post({ provider: "google", requestSignUp: true }), 404);

  const channelRoute = "/channels/29ee8238-46e8-4e0c-ab31-9afea30a0dce";
  const unlinked = await finish(await start({ intent: "signin", returnTo: channelRoute }), ownerGoogle);
  checkError(unlinked, "link_required");
  assert.equal(unlinked.redirect.pathname, channelRoute);
  assert.equal((await session(unlinked.cookie)).user, null);
  assert.deepEqual(await status(ownerCookie), { available: true, linked: false });

  const wrongLink = await finish(await start({ intent: "link" }, ownerCookie), profile("another-owner@gmail.com"));
  checkError(wrongLink, "email_mismatch");
  assert.deepEqual(await status(ownerCookie), { available: true, linked: false });
  const settingsRoute = `${channelRoute}?settings=security`;
  const linkGoogle = await nativeFlow({ intent: "link", returnTo: settingsRoute }, ownerGoogle, ownerCookie);
  assert.deepEqual(await status(ownerCookie), { available: true, linked: false });
  const linked = await linkGoogle(200);
  assert.deepEqual(await linked.json(), { url: settingsRoute });
  assert.deepEqual(await status(ownerCookie), { available: true, linked: true });

  const ownerSignIn = await start({ intent: "signin", returnTo: channelRoute });
  const blockedCallback = await callbackRequest(origin + ownerSignIn.callback(ownerGoogle), {
    "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors", Cookie: ownerSignIn.cookie,
  });
  assert.equal(blockedCallback.status, 403);
  await blockedCallback.body.cancel();
  const missingCookie = await finish(ownerSignIn, ownerGoogle, "");
  checkError(missingCookie);
  assert.equal((await session(missingCookie.cookie)).user, null);
  const signedIn = await finish(ownerSignIn, ownerGoogle);
  assert.equal(signedIn.redirect.pathname + signedIn.redirect.search, channelRoute);
  assert.deepEqual((await session(signedIn.cookie)).user, { id: ownerId, email: owner.email, name: owner.name });
  const replay = await finish(ownerSignIn, ownerGoogle);
  checkError(replay);
  assert.equal((await session(replay.cookie)).user, null);

  const signInPolicyPath = "/api/workspace/sign-in-policy";
  const { allowed } = await (await request(signInPolicyPath, { cookie: ownerCookie }, 200)).json();
  const updateSignInPolicy = async (body) => (await request(signInPolicyPath, { method: "PATCH", body, cookie: ownerCookie }, 200)).json();
  const pendingGoogle = await start({ intent: "signin" });
  const disabledGoogle = await updateSignInPolicy({ ...allowed, google: false });
  assert.equal(disabledGoogle.available.google, true);
  assert.equal(disabledGoogle.allowed.google, false);
  assert.equal((await session()).googleSignIn, false);
  const googleDisabled = await request(startPath, post({ intent: "signin" }));
  assert.ok([400, 401, 403, 404, 409].includes(googleDisabled.status));
  await googleDisabled.body.cancel();
  const pendingCallback = await callbackRequest(origin + pendingGoogle.callback(ownerGoogle), { ...googleNavigation, Cookie: pendingGoogle.cookie });
  assert.ok([302, 400, 401, 403, 404, 409].includes(pendingCallback.status));
  assert.equal((await session(cookiesFrom(pendingCallback))).user, null);
  await pendingCallback.body.cancel();
  assert.equal((await session(signedIn.cookie)).user.id, ownerId, "A Google session survives disabling new Google sign-ins");
  await updateSignInPolicy(allowed);
  assert.equal((await session()).googleSignIn, true);

  await mode("domains", ownerCookie, ["team.test"]);
  const invited = profile("teammate@example.test", { hd: "example.test" });
  const emailInvite = await (await request("/api/workspace/invites", post({ email: invited.email }, ownerCookie), 201)).json();
  const emailToken = new URL(emailInvite.url).hash.slice(1);
  const failedInvite = await finish(await start({ intent: "join", token: emailToken }), profile("someone-else@gmail.com"));
  checkError(failedInvite);
  assert.equal(failedInvite.redirect.hash, `#${emailToken}`);
  assert.equal((await session(failedInvite.cookie)).user, null);
  const invitedMember = await finish(await start({ intent: "join", token: emailToken }), invited);
  assert.equal(invitedMember.redirect.pathname + invitedMember.redirect.search + invitedMember.redirect.hash, "/");
  const { user: invitedUser } = await session(invitedMember.cookie);
  assert.equal(invitedUser.email, invited.email);
  const { members, invites } = await (await request("/api/workspace/members", { cookie: ownerCookie }, 200)).json();
  assert.ok(members.some((member) => member.email === invited.email && member.role === "member"));
  assert.ok(!invites.some(({ id }) => id === emailInvite.invite.id));
  await mode("invite", ownerCookie);

  const inviteLink = () => request("/api/workspace/invite-links", post({ expiresInDays: 1, maxJoins: 1 }, ownerCookie), 201)
    .then((response) => response.json());
  async function nativeFlow(input, identity, appCookie) {
    const verifier = secret();
    const state = secret();
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const startResponse = await request(startPath, { ...post({ ...input, native: { state, challenge } }, appCookie), retry: true }, 200);
    const launch = new URL((await startResponse.json()).url);
    assert.equal(launch.origin, origin);
    assert.equal(launch.pathname, "/api/auth/google/browser");
    assert.deepEqual([...launch.searchParams.keys()], ["ticket"]);
    const browser = await request(launch.pathname + launch.search, {}, 302);
    await request(launch.pathname + launch.search, {}, 400);
    const consent = new URL(browser.headers.get("location"));
    assert.equal(consent.origin, "https://accounts.google.com");
    const googleCode = Buffer.from(JSON.stringify({ claims: identity, challenge: consent.searchParams.get("code_challenge"),
      nonce: consent.searchParams.get("nonce") })).toString("base64url");
    const params = new URLSearchParams({ state: consent.searchParams.get("state"),
      ...identity ? { code: googleCode } : { error: "access_denied" } });
    const callback = await callbackRequest(origin + "/api/auth/callback/google?" + params, {
      ...googleNavigation, Cookie: cookiesFrom(browser),
    });
    const result = new URL(callback.headers.get("location"));
    assert.equal(result.protocol + "//" + result.host + result.pathname, "cloud.eldstad.app://google/callback");
    assert.equal(result.searchParams.get("state"), state);
    if (identity) assert.equal(result.href, `cloud.eldstad.app://google/callback?state=${state}&code=${result.searchParams.get("code")}`);
    if (!identity) {
      assert.equal(result.searchParams.get("error"), "cancelled");
      assert.equal(result.searchParams.has("code"), false);
      return;
    }
    assert.deepEqual([...result.searchParams.keys()].sort(), ["code", "state"]);
    const code = result.searchParams.get("code");
    assert.match(code, /^[a-zA-Z0-9_-]{43}$/);
    assert.equal((await session(cookiesFrom(callback, cookiesFrom(browser)))).user, null);
    return (expected, proof = verifier) => request("/api/auth/google/exchange",
      post({ code, verifier: proof }, cookiesFrom(startResponse, appCookie)), expected);
  }

  await updateSignInPolicy({ google: true, passkey: false, password: false, companySso: false });
  assert.equal((await session()).passwordSignIn, false);
  const nativeInvite = await inviteLink();
  const nativeMember = profile("native@gmail.com");
  await nativeFlow({ intent: "signin" });
  const redeem = await nativeFlow({ intent: "join", token: new URL(nativeInvite.url).hash.slice(1) }, nativeMember);
  await redeem(400, secret());
  const joined = await redeem(200);
  assert.deepEqual(await joined.json(), { url: "/" });
  assert.equal((await session(cookiesFrom(joined))).user.email, nativeMember.email);
  await redeem(400);
  const returning = await nativeFlow({ intent: "signin", returnTo: channelRoute }, nativeMember);
  const existingMember = await returning(200);
  assert.deepEqual(await existingMember.json(), { url: channelRoute });
  assert.equal((await session(cookiesFrom(existingMember))).user.email, nativeMember.email);
  const unknown = await nativeFlow({ intent: "signin" }, profile("unknown@gmail.com"));
  const rejected = await unknown(200);
  assert.equal((await rejected.json()).error, "link_required");
  assert.equal((await session(cookiesFrom(rejected))).user, null);
  await updateSignInPolicy(allowed);

  const revoked = await inviteLink();
  const revokedFlow = await start({ intent: "join", token: new URL(revoked.url).hash.slice(1) });
  await request(`/api/workspace/invite-links/${revoked.link.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
  const revokedReply = await finish(revokedFlow, profile("revoked-invite@gmail.com"));
  checkError(revokedReply, "join_unavailable");
  assert.equal((await session(revokedReply.cookie)).user, null);

  const limited = await inviteLink();
  const join = { intent: "join", token: new URL(limited.url).hash.slice(1) };
  const firstFlow = await start(join);
  const secondFlow = await start(join);
  const finalSlot = await Promise.all([
    finish(firstFlow, profile("first-slot@gmail.com")), finish(secondFlow, profile("second-slot@gmail.com")),
  ]);
  const accepted = await Promise.all(finalSlot.map(({ cookie }) => session(cookie)));
  assert.equal(accepted.filter(({ user }) => user).length, 1);
  checkError(finalSlot[accepted.findIndex(({ user }) => !user)], "join_unavailable");
  const { links } = await (await request("/api/workspace/joining", { cookie: ownerCookie }, 200)).json();
  assert.equal(links.find(({ id }) => id === limited.link.id).joinCount, 1);

  await mode("open", ownerCookie);
  assert.equal((await session()).openSignup, true);
  const thirdParty = await finish(await start({ intent: "join" }), profile("third-party@example.test"));
  checkError(thirdParty, "email_unverified");
  assert.equal((await session(thirdParty.cookie)).user, null);
  const open = await finish(await start({ intent: "join" }), profile("open-signup@gmail.com"));
  assert.equal((await session(open.cookie)).user.email, "open-signup@gmail.com");
  const pendingOpen = await start({ intent: "join" });
  await mode("invite", ownerCookie);
  const closed = await finish(pendingOpen, profile("closed-in-time@gmail.com"));
  checkError(closed, "join_unavailable");
  assert.equal((await session(closed.cookie)).user, null);

  await mode("domains", ownerCookie, ["team.test"]);
  assert.equal((await session()).openSignup, true);
  const pendingDomain = await start({ intent: "join" });
  await mode("domains", ownerCookie, ["partners.test"]);
  const removedDomain = await finish(pendingDomain, profile("former-domain@team.test", { hd: "team.test" }));
  checkError(removedDomain, "domain_not_allowed");
  assert.equal((await session(removedDomain.cookie)).user, null);
  const restrictedLink = await inviteLink();
  const restrictedJoin = { intent: "join", token: new URL(restrictedLink.url).hash.slice(1) };
  const wrongDomain = await finish(await start(restrictedJoin), profile("guest@dept.partners.test", { hd: "dept.partners.test" }));
  checkError(wrongDomain, "domain_not_allowed");
  assert.equal((await session(wrongDomain.cookie)).user, null);
  const approvedDomain = profile("approved@partners.test", { hd: "partners.test" });
  const approved = await finish(await start(restrictedJoin), approvedDomain);
  assert.equal((await session(approved.cookie)).user.email, approvedDomain.email);

  await request(`/api/workspace/members/${invitedUser.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
  assert.equal((await session(invitedMember.cookie)).user, null);
  const revokedMember = await finish(await start({ intent: "signin" }), invited);
  checkError(revokedMember);
  assert.equal((await session(revokedMember.cookie)).user, null);

  const accountRows = await pool.query(`select person.email, account."accessToken", account."refreshToken", account."idToken"
    from account join "user" as person on person.id = account."userId" where account."providerId" = 'google' order by person.email`);
  assert.equal(accountRows.rowCount, 6, "Only successful linking or admission persists a Google identity");
  for (const { accessToken, refreshToken, idToken } of accountRows.rows) assert.deepEqual([accessToken, refreshToken, idToken], [null, null, null]);
  const users = await pool.query('select email from "user"');
  assert.equal(users.rowCount, 6, "Rejected callbacks leave no orphaned workspace accounts");

  const joinPath = "/api/auth/provider-join";
  async function denied(options) {
    const response = await request(joinPath, options);
    assert.ok([400, 401, 403, 404, 409].includes(response.status), `Expected a rejected confirmation, received ${response.status}`);
    await response.body?.cancel();
    assert.equal((await session(cookiesFrom(response))).user, null);
  }
  async function preview(cookie, identity) {
    const response = await request(joinPath, { cookie }, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { confirmationId, ...details } = await response.json();
    assert.ok(confirmationId);
    assert.deepEqual(details, { email: identity.email, name: "Google Profile", provider: "google",
      providerName: "Google", workspaceName: "Google test" });
    assert.equal((await session(cookie)).user, null);
    assert.equal((await pool.query('select id from "user" where email = $1', [identity.email])).rowCount, 0);
    return { confirmationId };
  }
  const continueInput = { intent: "signin", returnTo: channelRoute };
  const outside = await finish(await start(continueInput), profile("outside@gmail.com"));
  checkError(outside, "domain_not_allowed");
  await denied({ cookie: outside.cookie });
  const changing = profile("changing@partners.test", { hd: "partners.test" });
  const beforeChange = await finish(await start(continueInput), changing);
  const oldConfirmation = await preview(beforeChange.cookie, changing);
  await mode("invite", ownerCookie);
  await denied(post(oldConfirmation, beforeChange.cookie));
  assert.equal((await pool.query('select id from "user" where email = $1', [changing.email])).rowCount, 0);

  await mode("open", ownerCookie);
  assert.equal((await session()).passwordSignIn, true);
  const differentSubject = await finish(await start(continueInput), profile(owner.email));
  checkError(differentSubject, "link_required");
  await denied({ cookie: differentSubject.cookie });
  const unverified = await finish(await start(continueInput), profile("unverified@gmail.com", { email_verified: false }));
  checkError(unverified);
  await denied({ cookie: unverified.cookie });

  const expiredIdentity = profile("expired@gmail.com");
  const expired = await finish(await start(continueInput), expiredIdentity);
  const expiredConsent = await preview(expired.cookie, expiredIdentity);
  await pool.query(`update verification set "expiresAt" = now() - interval '1 second' where identifier like 'provider-join:%'`);
  await denied({ cookie: expired.cookie });
  await denied(post(expiredConsent, expired.cookie));

  const webIdentity = profile("first-time@gmail.com");
  const pendingWeb = await finish(await start(continueInput), webIdentity);
  assert.equal(pendingWeb.redirect.searchParams.get("providerJoin"), "google");
  assert.ok(!pendingWeb.redirect.href.includes(webIdentity.email));
  const consent = await preview(pendingWeb.cookie, webIdentity);
  await denied(post(consent));
  await denied(post(oldConfirmation, pendingWeb.cookie));
  const confirm = () => request(joinPath, post(consent, pendingWeb.cookie));
  const attempts = await Promise.all([confirm(), confirm()]);
  assert.equal(attempts.filter((response) => response.ok).length, 1, "Only one confirmation may succeed");
  const completed = attempts.find((response) => response.ok);
  assert.deepEqual(await completed.json(), { url: channelRoute });
  assert.equal((await session(cookiesFrom(completed))).user.email, webIdentity.email);
  await denied(post(consent, pendingWeb.cookie));
  const repeat = await finish(await start(continueInput), webIdentity);
  assert.equal(repeat.redirect.pathname + repeat.redirect.search, channelRoute);
  assert.equal((await session(repeat.cookie)).user.email, webIdentity.email);

  const nativeIdentity = profile("first-time-native@gmail.com");
  const exchange = await nativeFlow(continueInput, nativeIdentity);
  const exchanged = await exchange(200);
  const nativeUrl = new URL((await exchanged.json()).url, origin);
  assert.equal(nativeUrl.searchParams.get("providerJoin"), "google");
  const appCookie = cookiesFrom(exchanged);
  const nativeConsent = await preview(appCookie, nativeIdentity);
  await exchange(400);
  const nativeConfirmed = await request(joinPath, post(nativeConsent, appCookie), 200);
  assert.deepEqual(await nativeConfirmed.json(), { url: channelRoute });
  assert.equal((await session(cookiesFrom(nativeConfirmed))).user.email, nativeIdentity.email);

  const privateChannel = await (await request("/api/chat/channels", post({ name: "guest-review", visibility: "private" }, ownerCookie), 201)).json();
  const guestAccessPath = `/api/chat/channels/${privateChannel.channel.id}/guest-access`;
  const guestIdentity = profile("channel-guest@gmail.com");
  const guestInvite = await (await request(guestAccessPath, post({ email: guestIdentity.email }, ownerCookie), 201)).json();
  const guestJoin = { intent: "join", token: new URL(guestInvite.url).hash.slice(1) };
  const wrongGuest = await finish(await start(guestJoin), profile("not-the-guest@gmail.com"));
  checkError(wrongGuest);
  assert.equal(wrongGuest.redirect.pathname, "/guest-join");
  assert.equal(wrongGuest.redirect.hash, `#${guestJoin.token}`);
  const guest = await finish(await start(guestJoin), guestIdentity);
  const guestSession = (await session(guest.cookie)).user;
  assert.equal(guestSession.email, guestIdentity.email);
  assert.equal(guestSession.guest, true);
  const scopedChat = await (await request("/api/guest/chat", { cookie: guest.cookie }, 200)).json();
  assert.equal(scopedChat.channel.id, privateChannel.channel.id);
  await request("/api/chat/channels", { cookie: guest.cookie }, 403);
});
