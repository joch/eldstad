import assert from "node:assert/strict";
import { test } from "node:test";
import { google } from "better-auth/social-providers";
import { googleAuthOptions, readGoogleConfig } from "./google-auth.js";
import type { ChatStore } from "./store.js";

const credentials = { ELDSTAD_GOOGLE_CLIENT_ID: "fixture", ELDSTAD_GOOGLE_CLIENT_SECRET: "fixture" };

test("Google domain restrictions fail closed on invalid configuration", () => {
  for (const domain of ["*", "@example.com", ".example.com", "example.com,other.org"]) {
    assert.throws(() => readGoogleConfig({ ...credentials, ELDSTAD_GOOGLE_ALLOWED_DOMAIN: domain }), /ALLOWED_DOMAIN/);
  }
  assert.throws(() => readGoogleConfig({ ELDSTAD_GOOGLE_ALLOWED_DOMAIN: "example.com" }), /CLIENT_ID/);
});

async function accepts(email: string, hd?: string, verified = true, domain = "Example.COM") {
  const config = readGoogleConfig({ ...credentials, ELDSTAD_GOOGLE_ALLOWED_DOMAIN: domain })!;
  // Stop at the first workspace check, before any join, link or sign-in side effects.
  const allowed = new Error("reached workspace checks");
  const store = { allowsSignInMethod: async () => { throw allowed; } } as unknown as ChatStore;
  const options = googleAuthOptions(config, store).socialProviders!.google!;
  assert.equal(typeof options, "object");
  if (typeof options !== "object") throw new Error("Expected Google options");
  const provider = google(options);
  const claims = { sub: "member", email, hd, email_verified: verified };
  const idToken = "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".";
  const profile = await provider.getUserInfo({ idToken });
  if (!profile) return false;
  try {
    await options.getAccountFields!({}, profile.user);
  } catch (error) {
    if (error === allowed) return true;
    assert.match(String((error as { body?: { code?: string } }).body?.code), /^domain_not_allowed$/);
    return false;
  }
  assert.fail("Expected workspace checks or a domain rejection");
}

test("Google callbacks require both exact Workspace domain and verified email when configured", async () => {
  assert.equal(await accepts("person@EXAMPLE.com", "example.com"), true);
  assert.equal(await accepts("person@example.com", "example.com", false), false);
  assert.equal(await accepts("person@sub.example.com", "example.com"), false);
  assert.equal(await accepts("person@other.org", "example.com"), false);
  assert.equal(await accepts("person@example.com", "other.org"), false);
  assert.equal(await accepts("person@example.com"), false);
  assert.equal(await accepts("person@gmail.com", undefined, true, ""), true);
});
