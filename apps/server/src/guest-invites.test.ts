import assert from "node:assert/strict";
import { mock, test } from "node:test";
import Fastify from "fastify";
import { registerGuestInviteRoutes } from "./guest-invites.js";
import { RequestError } from "./request-error.js";
import { invitationUnavailable } from "./store-signup.js";

const active = `eld_guest_verify_${"a".repeat(43)}`;
const expired = `eld_guest_verify_${"b".repeat(43)}`;
const disabled = `eld_guest_verify_${"c".repeat(43)}`;
const unknown = `eld_guest_verify_${"d".repeat(43)}`;
const secondActive = `eld_guest_verify_${"e".repeat(43)}`;
const thirdActive = `eld_guest_verify_${"f".repeat(43)}`;
const email = "guest@example.test";
const password = "a guest test password";

function guestSignup(hash = mock.fn(async (_password: string) => "test-password-hash")) {
  const app = Fastify();
  const unexpected = async () => assert.fail("Unexpected store call");
  const requireGuestSignupVerification = mock.fn(async (token: string) => {
    if (token === disabled) throw new RequestError(403, "This sign-in method is disabled for the workspace.");
    if (![active, secondActive, thirdActive].includes(token)) throw invitationUnavailable();
    return { id: token.slice(-1), email };
  });
  const finishGuestSignup = mock.fn(async (_token: string, input: { name: string; email: string; passwordHash: string }) => ({ email: input.email }));
  registerGuestInviteRoutes(app, {
    publicSignInMethods: unexpected,
    listChannelGuestAccess: unexpected,
    createChannelGuestInvitation: unexpected,
    revokeChannelGuestInvitation: unexpected,
    revokeChannelGuest: unexpected,
    guestInvitationInfo: unexpected,
    requireGuestSignupVerification,
    finishGuestSignup,
  }, "https://eldstad.example.test", unexpected, { passkey: false, google: false }, undefined, hash);

  return {
    app, hash, finishGuestSignup,
    complete: (token: string) => app.inject({ method: "POST", url: "/api/guest/signup/complete", payload: { token, name: " Maya ", password } }),
  };
}

test("guest completion hashes only after an active token and the sign-in policy are checked", async (t) => {
  const { app, complete, hash, finishGuestSignup } = guestSignup();
  t.after(() => app.close());

  assert.equal((await complete(unknown)).statusCode, 404);
  assert.equal((await complete(expired)).statusCode, 404);
  assert.equal((await complete(disabled)).statusCode, 403);
  assert.equal(hash.mock.callCount(), 0);
  assert.equal(finishGuestSignup.mock.callCount(), 0);

  const done = await complete(active);
  assert.equal(done.statusCode, 201);
  assert.deepEqual(done.json(), { email });
  assert.deepEqual(hash.mock.calls[0]?.arguments, [password]);
  assert.deepEqual(finishGuestSignup.mock.calls[0]?.arguments, [active, { name: "Maya", email, passwordHash: "test-password-hash" }]);
});

test("guest completion caps in-flight signups and releases the available slots", { timeout: 5000 }, async (t) => {
  const started = [0, 1].map(() => ({ resolve: () => {} }));
  const pendingStarts = started.map((slot) => new Promise<void>((resolve) => { slot.resolve = resolve; }));
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let hashes = 0;
  const hash = mock.fn((_password: string) => {
    started[hashes++]?.resolve();
    return held.then(() => "test-password-hash");
  });
  const { app, complete } = guestSignup(hash);
  t.after(() => app.close());
  const first = complete(active);
  let second;
  try {
    await pendingStarts[0];
    const busy = await complete(active);
    assert.equal(busy.statusCode, 429);
    assert.equal(hash.mock.callCount(), 1);
    second = complete(secondActive);
    await pendingStarts[1];
    assert.equal((await complete(thirdActive)).statusCode, 429);
    assert.equal(hash.mock.callCount(), 2);
  } finally {
    release();
  }
  assert.equal((await first).statusCode, 201);
  assert.equal((await second).statusCode, 201);
  assert.equal((await complete(thirdActive)).statusCode, 201);
});
