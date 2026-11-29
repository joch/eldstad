import assert from "node:assert/strict";
import { test } from "node:test";
import { readSignupChallenge } from "./signup-challenge.js";

const keys = { ELDSTAD_TURNSTILE_SITE_KEY: "public-key", ELDSTAD_TURNSTILE_SECRET_KEY: "secret-key" };
const valid = { success: true, action: "signup", hostname: "community.example.test" };

test("signup challenge is optional and requires a complete configuration", () => {
  assert.equal(readSignupChallenge({}, valid.hostname), undefined);
  assert.throws(() => readSignupChallenge({ ELDSTAD_TURNSTILE_SITE_KEY: "public-key" }, valid.hostname), /Set both/);
  assert.equal(readSignupChallenge(keys, valid.hostname)?.siteKey, keys.ELDSTAD_TURNSTILE_SITE_KEY);
});

test("signup verification requires provider success, the signup action and this workspace hostname", async (t) => {
  const challenge = readSignupChallenge(keys, valid.hostname)!;
  const responses = [
    Response.json({ ...valid, success: false }),
    Response.json({ ...valid, action: "another-action" }),
    Response.json({ ...valid, hostname: "other.example.test" }),
    new Response("unavailable", { status: 503 }),
    Response.json(valid),
  ];
  const fetchSpy = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    assert.equal(options.method, "POST");
    assert.ok(options.body instanceof URLSearchParams);
    assert.equal(options.body.get("secret"), keys.ELDSTAD_TURNSTILE_SECRET_KEY);
    assert.equal(options.body.get("response"), "new-token");
    return responses.shift()!;
  });
  await assert.rejects(challenge.verify(undefined), { statusCode: 403 });
  await assert.rejects(challenge.verify("x".repeat(2049)), { statusCode: 403 });
  assert.equal(fetchSpy.mock.callCount(), 0);
  for (let count = 0; count < 3; count++) await assert.rejects(challenge.verify("new-token"), { statusCode: 403 });
  await assert.rejects(challenge.verify("new-token"), { statusCode: 503 });
  await challenge.verify("new-token");
  await assert.rejects(challenge.verify("new-token"), { statusCode: 403 });
  assert.equal(fetchSpy.mock.callCount(), 5);
});

test("signup verification rejects concurrent reuse of the same token", async (t) => {
  const challenge = readSignupChallenge(keys, valid.hostname)!;
  let respond!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { respond = resolve; });
  const fetchSpy = t.mock.method(globalThis, "fetch", () => response);
  const verification = challenge.verify("new-token");
  await assert.rejects(challenge.verify("new-token"), { statusCode: 403 });
  respond(Response.json(valid));
  await verification;
  assert.equal(fetchSpy.mock.callCount(), 1);
});
