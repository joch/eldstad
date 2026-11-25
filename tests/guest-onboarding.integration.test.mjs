import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

const originSetting = process.env.ELDSTAD_GUEST_TEST_URL;
const setupToken = process.env.ELDSTAD_GUEST_TEST_SETUP_TOKEN;
const inboxSetting = process.env.ELDSTAD_GUEST_TEST_INBOX_URL;
const localHosts = ["localhost", "127.0.0.1", "[::1]"];

function loopbackOrigin(setting) {
  const url = new URL(setting);
  assert.match(url.protocol, /^https?:$/);
  assert.ok(localHosts.includes(url.hostname));
  assert.equal(url.href, url.origin + "/");
  return url.origin;
}

test("email-verified guest invitations grant and revoke one channel", {
  skip: !(originSetting || setupToken || inboxSetting) && "Configure a disposable workspace and SMTP inbox via ELDSTAD_GUEST_TEST_*.",
  timeout: 50_000,
}, async () => {
  assert.ok(originSetting && setupToken && inboxSetting);
  const origin = loopbackOrigin(originSetting);
  const inbox = loopbackOrigin(inboxSetting);
  const testId = randomUUID();
  const password = randomBytes(24).toString("hex");
  const email = (name, domain = "outside.example") => `${name}-${testId}@${domain}`;
  const channels = "/api/chat/channels";
  const guestApi = "/api/guest";
  const unavailable = [400, 401, 403, 404, 409, 422];

  async function request(path, { method = "GET", body, cookie, retry = false } = {}, expected = 200) {
    const send = () => fetch(origin + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(7_000),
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
    const statuses = Array.isArray(expected) ? expected : [expected];
    assert.ok(statuses.includes(response.status), `${method} ${path} expected ${statuses.join(" or ")}, received ${response.status}.`);
    return response;
  }

  const json = async (path, options, expected) => (await request(path, options, expected)).json();
  const post = (body, cookie) => ({ method: "POST", body, cookie });
  const session = (cookie) => json("/api/session", { cookie });
  const signIn = async (address, secret = password) => {
    const response = await request("/api/auth/sign-in/email", { ...post({ email: address, password: secret }), retry: true });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  };
  const createChannel = async (name, visibility) => (await json(channels, post({ name, description: "", visibility }, owner), 201)).channel;
  const guestAccess = (channel) => `${channels}/${channel.id}/guest-access`;
  const invite = (channel, address) => json(guestAccess(channel), post({ email: address }, owner), 201);
  const tokenFor = (url) => new URL(url).hash.slice(1);

  async function tokenFromInbox(address, path) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const index = await fetch(inbox + "/api/v1/messages", { signal: AbortSignal.timeout(3_000) });
      assert.equal(index.status, 200);
      const { messages } = await index.json();
      for (const message of messages.filter((item) => item.To.some((entry) => entry.Address === address))) {
        const detail = await fetch(inbox + "/api/v1/message/" + encodeURIComponent(message.ID), { signal: AbortSignal.timeout(3_000) });
        assert.equal(detail.status, 200);
        const { Text } = await detail.json();
        const link = Text.split(/\s+/).find((part) => part.startsWith(origin + path));
        if (link) return tokenFor(link);
      }
      await wait(100);
    }
    assert.fail(`Email with a ${path} link did not reach the disposable SMTP inbox.`);
  }

  assert.equal((await session()).setupRequired, true, "Use a fresh disposable workspace.");
  const ownerEmail = email("owner", "team.example");
  await request("/api/workspace/setup", post({ token: setupToken, email: ownerEmail, name: "Nora", password, workspaceName: "Guest review" }), 201);
  const owner = await signIn(ownerEmail);
  await request("/api/workspace/joining", {
    method: "PATCH", body: { mode: "domains", allowedDomains: ["team.example"] }, cookie: owner,
  }, 204);

  const privateChannel = await createChannel("partner-review", "private");
  const otherPrivateChannel = await createChannel("private-planning", "private");
  const workspaceChannel = await createChannel("workspace-planning", "workspace");
  const guestEmail = email("guest");
  const pendingEmail = email("canceled");
  await request(guestAccess(workspaceChannel), post({ email: guestEmail }, owner), unavailable);
  await request(guestAccess(privateChannel), post({ email: guestEmail }), 401);
  await request("/api/workspace/signup/request", post({ email: guestEmail }), 403);

  const pending = await invite(privateChannel, pendingEmail);
  await request(`${guestAccess(privateChannel)}/invitations/${pending.invitation.id}`, { method: "DELETE", cookie: owner }, 204);
  await request(guestApi + "/invitation", post({ token: tokenFor(pending.url) }), unavailable);
  await request(guestApi + "/signup/request", post({ token: tokenFor(pending.url) }), unavailable);

  const issued = await invite(privateChannel, guestEmail);
  const invitationUrl = new URL(issued.url);
  const inviteToken = tokenFor(issued.url);
  assert.equal(invitationUrl.origin, origin);
  assert.equal(invitationUrl.pathname, "/guest-join");
  assert.match(inviteToken, /^eld_guest_[A-Za-z0-9_-]{43}$/);
  const before = await json(guestAccess(privateChannel), { cookie: owner });
  assert.deepEqual(before.invitations.map(({ email: address }) => address), [guestEmail]);
  assert.deepEqual(before.guests, []);
  const welcome = await json(guestApi + "/invitation", post({ token: inviteToken }));
  assert.deepEqual(welcome.channel, { id: privateChannel.id, name: "partner-review" });
  assert.equal(welcome.email, guestEmail);
  assert.equal(welcome.verificationByEmail, true);

  await request("/api/workspace/join", post({ token: inviteToken, name: "Maya", email: guestEmail, password }), unavailable);
  await request(guestApi + "/signup/complete", post({ token: inviteToken, name: "Maya", password }), unavailable);
  await request(guestApi + "/signup/request", post({ token: inviteToken }), [202, 204]);
  const verification = await tokenFromInbox(guestEmail, "/guest-join#eld_guest_verify_");
  assert.match(verification, /^eld_guest_verify_[A-Za-z0-9_-]{43}$/);
  await request("/api/workspace/signup/complete", post({ token: verification, name: "Maya", password }), unavailable);
  const accepted = await json(guestApi + "/signup/complete", post({ token: verification, name: "Maya", password }), 201);
  assert.equal(accepted.email, guestEmail);
  await request(guestApi + "/signup/complete", post({ token: verification, name: "Maya", password }), unavailable);
  await request(guestApi + "/invitation", post({ token: inviteToken }), unavailable);

  const guest = await signIn(guestEmail);
  const who = (await session(guest)).user;
  assert.equal(who.email, guestEmail);
  assert.equal((await json(guestApi + "/chat", { cookie: guest })).channel.id, privateChannel.id);
  for (const restricted of [
    channels, `/api/chat?channelId=${privateChannel.id}`, `/api/chat?channelId=${otherPrivateChannel.id}`,
    "/api/workspace/members", guestAccess(privateChannel),
  ]) await request(restricted, { cookie: guest }, unavailable);
  const after = await json(guestAccess(privateChannel), { cookie: owner });
  assert.deepEqual(after.invitations, []);
  assert.deepEqual(after.guests.map(({ id, email: address }) => ({ id, email: address })), [{ id: who.id, email: guestEmail }]);

  await request("/api/workspace/password-reset/request", post({ email: guestEmail }), 202);
  const reset = await tokenFromInbox(guestEmail, "/reset-password#");
  const newPassword = randomBytes(24).toString("hex");
  await request("/api/workspace/password-reset", post({ token: reset, password: newPassword }), 204);
  assert.equal((await session(guest)).user, null);
  const recoveredGuest = await signIn(guestEmail, newPassword);
  assert.equal((await session(recoveredGuest)).user.id, who.id);
  assert.equal((await json(guestApi + "/chat", { cookie: recoveredGuest })).channel.id, privateChannel.id);
  await request("/api/workspace/members", { cookie: recoveredGuest }, unavailable);

  await request(`${guestAccess(privateChannel)}/members/${who.id}`, { method: "DELETE", cookie: owner }, 204);
  assert.equal((await session(recoveredGuest)).user, null);
  await request(guestApi + "/chat", { cookie: recoveredGuest }, unavailable);
  await request("/api/auth/sign-in/email", { ...post({ email: guestEmail, password: newPassword }), retry: true }, unavailable);
  assert.deepEqual((await json(guestAccess(privateChannel), { cookie: owner })).guests, []);
});
