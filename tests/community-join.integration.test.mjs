import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const originSetting = process.env.ELDSTAD_COMMUNITY_JOIN_TEST_URL;
const setupToken = process.env.ELDSTAD_COMMUNITY_JOIN_TEST_SETUP_TOKEN;
const publicPath = "/api/workspace/community-join";
const settingsPath = publicPath + "/settings";
const rulesPath = publicPath + "/policies/rules";
const privacyPath = publicPath + "/policies/privacy";

test("community join pages expose only the workspace identity and owner-published policy links", {
  skip: !originSetting && !setupToken && "Configure a fresh disposable workspace with a verified sign-in method.",
  timeout: 30_000,
}, async () => {
  assert.ok(originSetting && setupToken, "both community join test variables are required");
  const origin = new URL(originSetting);
  assert.match(origin.protocol, /^https?:$/);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname));
  assert.equal(origin.href, `${origin.origin}/`);

  async function request(path, { method = "GET", cookie, body } = {}, expected = 200) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin.origin);
    const response = await fetch(url, {
      method, redirect: "error", signal: AbortSignal.timeout(7_000),
      headers: {
        Origin: origin.origin,
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status !== expected) assert.fail(`${method} ${path}: expected ${expected}, got ${response.status} ${await response.text()}`);
    return response;
  }
  const json = async (path, options, expected) => (await request(path, options, expected)).json();
  const account = (name) => ({ name, email: `${name.toLowerCase()}@example.test`, password: randomBytes(24).toString("hex") });
  const post = (body, cookie) => ({ method: "POST", body, cookie });
  const put = (body, cookie) => ({ method: "PUT", body, cookie });
  const patch = (body, cookie) => ({ method: "PATCH", body, cookie });

  async function signIn({ email, password }) {
    const response = await request("/api/auth/sign-in/email", post({ email, password }));
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    await response.body?.cancel();
    return cookie;
  }

  assert.equal((await json("/api/session")).setupRequired, true, "use an empty non-demo workspace");
  assert.deepEqual(await json(publicPath, post({})), {});
  await request(rulesPath, undefined, 404);
  await request(settingsPath, undefined, 401);
  const workspaceName = "The Trail Club";
  const owner = account("Owner");
  await request("/api/workspace/setup", post({ ...owner, token: setupToken, workspaceName }), 201);
  const ownerCookie = await signIn(owner);
  const workspace = await json("/api/workspace/settings", { cookie: ownerCookie });
  const joining = await json("/api/workspace/joining", { cookie: ownerCookie });
  assert.ok(joining.emailConfigured || joining.googleConfigured || joining.companySsoConfigured,
    "enable local mail or a verified identity provider for the disposable workspace");
  const configureSafeguards = (communityMode) => json("/api/workspace/settings",
    patch({ name: workspaceName, defaultChannelId: workspace.defaultChannelId, communityMode }, ownerCookie));
  const allowSignup = (mode) => request("/api/workspace/joining", patch({ mode }, ownerCookie), 204);
  assert.deepEqual(await json(settingsPath, { cookie: ownerCookie }), {});
  await configureSafeguards(true);
  assert.deepEqual(await json(publicPath, post({})), {}, "invite-only workspaces require a current invite");
  await allowSignup("open");
  assert.deepEqual(await json(publicPath, post({})), { page: { name: workspaceName } });

  const links = { rulesUrl: "https://example.test/rules", privacyUrl: "https://example.test/privacy",
    abuseContactUrl: "mailto:abuse@example.test" };
  assert.deepEqual(await json(settingsPath, put({ ...links, rulesUrl: "  https://EXAMPLE.test/rules  " }, ownerCookie)), links);
  const response = await request(publicPath, post({}));
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { page: { name: workspaceName, ...links } });
  for (const invalid of [
    { rulesUrl: "http://example.test/rules" },
    { privacyUrl: "javascript:alert(1)" },
    { privacyUrl: "https://account:password@example.test/privacy" },
    { rulesUrl: "mailto:abuse@example.test" },
    { abuseContactUrl: "mailto:abuse@example.test?body=spoofed" },
    { abuseContactUrl: "mailto:abuse%0a@example.test" },
  ]) await request(settingsPath, put(invalid, ownerCookie), 400);
  assert.deepEqual(await json(settingsPath, { cookie: ownerCookie }), links, "invalid input must not replace existing links");
  await configureSafeguards(false);
  assert.deepEqual(await json(publicPath, post({})), {});
  await configureSafeguards(true);
  await allowSignup("invite");
  assert.deepEqual(await json(publicPath, post({})), {});
  assert.deepEqual(await json(publicPath, post({ token: `eld_link_${"x".repeat(43)}` })), {});
  await request(publicPath, post({ token: "invalid" }), 400);

  const share = await json("/api/workspace/invite-links", post({ expiresInDays: 2, maxJoins: 1 }, ownerCookie), 201);
  const shareToken = new URL(share.url).hash.slice(1);
  assert.deepEqual(await json(publicPath, post({ token: shareToken })), { page: { name: workspaceName, ...links } });
  await request(`/api/workspace/invite-links/${share.link.id}`, { method: "DELETE", cookie: ownerCookie }, 204);
  assert.deepEqual(await json(publicPath, post({ token: shareToken })), {});

  const member = account("Member");
  const invite = await json("/api/workspace/invites", post({ email: member.email }, ownerCookie), 201);
  const token = new URL(invite.url).hash.slice(1);
  assert.deepEqual(await json(publicPath, post({ token })), { page: { name: workspaceName, ...links } });
  await request("/api/workspace/join", post({ ...member, token }), 201);
  assert.deepEqual(await json(publicPath, post({ token })), {});
  const memberCookie = await signIn(member);
  await request(settingsPath, { cookie: memberCookie }, 403);
  await request(settingsPath, put({}, memberCookie), 403);
  const { user } = await json("/api/session", { cookie: memberCookie });
  await request(`/api/workspace/members/${user.id}/role`, patch({ role: "admin" }, ownerCookie));
  await request(settingsPath, { cookie: memberCookie }, 403);
  await request(settingsPath, put({}, memberCookie), 403);

  assert.deepEqual(await json(settingsPath, put({ privacyUrl: "", abuseContactUrl: "https://example.test/contact" }, ownerCookie)),
    { abuseContactUrl: "https://example.test/contact" });
  await allowSignup("open");
  assert.deepEqual(await json(publicPath, post({})), { page: { name: workspaceName, abuseContactUrl: "https://example.test/contact" } });

  const rulesText = "Respect other members.\n\nKeep examples like <markup> & links in context.";
  const privacyText = "This notice applies to the Trail Club workspace.";
  const hosted = { rulesText, privacyUrl: links.privacyUrl, abuseContactUrl: links.abuseContactUrl };
  assert.deepEqual(await json(settingsPath, put({ ...hosted, rulesText: `  ${rulesText}\n` }, ownerCookie)), hosted);
  assert.deepEqual(await json(settingsPath, { cookie: ownerCookie }), hosted);
  assert.deepEqual(await json(publicPath, post({})), { page: {
    name: workspaceName, rulesHosted: true, privacyUrl: links.privacyUrl, abuseContactUrl: links.abuseContactUrl,
  } });
  const rulesResponse = await request(rulesPath);
  assert.equal(rulesResponse.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await rulesResponse.json(), { name: workspaceName, text: rulesText });
  await request(privacyPath, undefined, 404);
  await request(settingsPath, put({ rulesText: "Unauthorized change" }, memberCookie), 403);
  for (const invalid of [
    { rulesText, rulesUrl: links.rulesUrl },
    { privacyText: "x".repeat(12_001) },
    { privacyText: "Invalid\u0000text" },
  ]) await request(settingsPath, put(invalid, ownerCookie), 400);
  assert.deepEqual(await json(settingsPath, { cookie: ownerCookie }), hosted);

  await allowSignup("invite");
  assert.deepEqual(await json(publicPath, post({})), {});
  assert.deepEqual(await json(rulesPath), { name: workspaceName, text: rulesText });
  const hostedInvite = await json("/api/workspace/invites", post({ email: account("NewMember").email }, ownerCookie), 201);
  const hostedInviteToken = new URL(hostedInvite.url).hash.slice(1);
  assert.deepEqual(await json(publicPath, post({ token: hostedInviteToken })), { page: {
    name: workspaceName, rulesHosted: true, privacyUrl: links.privacyUrl, abuseContactUrl: links.abuseContactUrl,
  } });
  await configureSafeguards(false);
  await request(rulesPath, undefined, 404);
  await configureSafeguards(true);

  const legacyUpdate = { privacyUrl: links.privacyUrl, abuseContactUrl: "https://example.test/contact" };
  assert.deepEqual(await json(settingsPath, put(legacyUpdate, ownerCookie)), { ...legacyUpdate, rulesText });
  const swapped = { rulesUrl: links.rulesUrl, privacyText };
  assert.deepEqual(await json(settingsPath, put({ ...swapped, rulesText: "", privacyUrl: "" }, ownerCookie)), swapped);
  await request(rulesPath, undefined, 404);
  assert.deepEqual(await json(privacyPath), { name: workspaceName, text: privacyText });
  assert.deepEqual(await json(settingsPath, put({ privacyText: "  " }, ownerCookie)), {});
  await request(privacyPath, undefined, 404);

  await request(`/api/workspace/members/${user.id}/role`, patch({ role: "owner" }, ownerCookie));
  const { user: formerOwner } = await json("/api/session", { cookie: ownerCookie });
  await request(`/api/workspace/members/${formerOwner.id}/role`, patch({ role: "member" }, memberCookie));
  await request(settingsPath, { cookie: ownerCookie }, 403);
  await request(settingsPath, put({}, ownerCookie), 403);
});
