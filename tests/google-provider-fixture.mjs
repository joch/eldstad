import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

const keyId = "eldstad-google-test";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const googleFetch = globalThis.fetch;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

// Keep Fastify, Better Auth, and PostgreSQL real. Substitute only Google's HTTPS responses.
globalThis.fetch = async (input, options) => {
  const request = new Request(input, options);
  if (request.url === "https://www.googleapis.com/oauth2/v3/certs") {
    return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId, alg: "RS256", use: "sig" }] });
  }
  if (request.url === "https://oauth2.googleapis.com/token") {
    assert.equal(request.method, "POST");
    const grant = new URLSearchParams(await request.text());
    assert.equal(grant.get("grant_type"), "authorization_code");
    assert.equal(grant.get("redirect_uri"), `${process.env.BETTER_AUTH_URL}/api/auth/callback/google`);
    const { claims, challenge, nonce } = JSON.parse(Buffer.from(grant.get("code"), "base64url").toString());
    const verifier = grant.get("code_verifier");
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
    const iat = Math.floor(Date.now() / 1000);
    const signed = `${encode({ alg: "RS256", kid: keyId })}.${encode({
      iss: "https://accounts.google.com", aud: process.env.ELDSTAD_GOOGLE_CLIENT_ID, iat, exp: iat + 300,
      name: "Google Profile", email_verified: true, ...(nonce && { nonce }), ...claims,
    })}`;
    return Response.json({
      access_token: "google-test-access", refresh_token: "google-test-refresh", token_type: "Bearer", expires_in: 300,
      scope: "openid email profile", id_token: `${signed}.${sign("RSA-SHA256", Buffer.from(signed), privateKey).toString("base64url")}`,
    });
  }
  assert.ok(!/(?:^|\.)(?:google\.com|googleapis\.com)$/.test(new URL(request.url).hostname), "Unexpected outbound Google request");
  return googleFetch(request);
};
