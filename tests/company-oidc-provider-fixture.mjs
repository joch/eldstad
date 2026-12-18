import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

export const oidcIssuer = "https://oidc.example.test";
export const oidcClientId = "eldstad-integration-client";
export const oidcCallbackPath = "/api/auth/company-sso/callback";

if (process.env.ELDSTAD_OIDC_FIXTURE_SECRET) {
  const keyId = "eldstad-oidc-integration";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { privateKey: wrongKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const originalFetch = globalThis.fetch;

  // Stub the provider and signup challenge responses. The OIDC library still validates the real token and response.
  globalThis.fetch = async (input, options) => {
    const request = new Request(input, options);
    const url = new URL(request.url);
    if (url.href === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      const form = new URLSearchParams(await request.text());
      assert.equal(form.get("secret"), process.env.ELDSTAD_TURNSTILE_SECRET_KEY);
      return Response.json({ success: form.get("response")?.startsWith("verified-"), action: "signup", hostname: "127.0.0.1" });
    }
    if (url.origin !== oidcIssuer) return originalFetch(input, options);
    if (url.pathname === "/.well-known/openid-configuration") {
      assert.equal(request.method, "GET");
      return Response.json({
        issuer: oidcIssuer,
        authorization_endpoint: `${oidcIssuer}/authorize`,
        token_endpoint: `${oidcIssuer}/token`,
        jwks_uri: `${oidcIssuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/jwks") {
      assert.equal(request.method, "GET");
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyId, alg: "RS256", use: "sig" }] });
    }
    assert.equal(url.pathname, "/token");
    assert.equal(request.method, "POST");
    const auth = request.headers.get("authorization");
    assert.match(auth, /^Basic [A-Za-z0-9+/]+=*$/);
    const credentials = Buffer.from(auth.slice(6), "base64").toString().split(":").map(decodeURIComponent);
    assert.deepEqual(credentials, [oidcClientId, process.env.ELDSTAD_OIDC_FIXTURE_SECRET]);
    const grant = new URLSearchParams(await request.text());
    assert.equal(grant.get("grant_type"), "authorization_code");
    assert.equal(grant.get("redirect_uri"), `${process.env.BETTER_AUTH_URL}${oidcCallbackPath}`);
    const { challenge, nonce, claims, invalidSignature } = JSON.parse(Buffer.from(grant.get("code"), "base64url").toString());
    assert.equal(createHash("sha256").update(grant.get("code_verifier")).digest("base64url"), challenge);
    const iat = Math.floor(Date.now() / 1000);
    const jwt = `${encode({ alg: "RS256", kid: keyId })}.${encode({
      iss: oidcIssuer, aud: oidcClientId, nonce, iat, exp: iat + 300, email_verified: true, ...claims,
    })}`;
    return Response.json({
      id_token: `${jwt}.${sign("RSA-SHA256", Buffer.from(jwt), invalidSignature ? wrongKey : privateKey).toString("base64url")}`,
      access_token: "fixture-access-token", refresh_token: "fixture-refresh-token", token_type: "Bearer", expires_in: 300,
    });
  };
}
