import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

export const oauthServer = "https://oauth-crm.eldstad.example.test/mcp";
export const oauthIssuer = "https://auth.eldstad.example.test";
export const oauthCallbackPath = "/api/workspace/built-in-agent/connector/oauth/callback";
export const personalOAuthCallbackPath = "/api/personal-agent/connectors/oauth/callback";
export const oauthAuthorizationPath = "/authorize";
export const oauthScope = "customers:read";
export const oauthAnswer = "Contoso has 120 seats.";
export const oauthRefreshedAnswer = "Contoso has 125 seats.";
const resourceMetadata = new URL("/.well-known/oauth-protected-resource/mcp", oauthServer).href;
const authorizationMetadata = new URL("/.well-known/oauth-authorization-server", oauthIssuer).href;
const tokenEndpoint = new URL("/token", oauthIssuer).href;
const registrationEndpoint = new URL("/register", oauthIssuer).href;

export function createConnectorOAuthFixture(appOrigin) {
  const registrations = new Map();
  let redeemed = 0;
  const activeAccess = new Map();
  const activeRefresh = new Map();

  function issueTokens(clientId, { expired, refreshed, revoked = false }) {
    const access = `oauth-fixture-access-${randomUUID()}`;
    const refresh = `oauth-fixture-refresh-${randomUUID()}`;
    if (!expired) activeAccess.set(access, { refreshed, clientId });
    activeRefresh.set(refresh, { clientId, revoked });
    return Response.json({ access_token: access, refresh_token: refresh, token_type: "Bearer",
      expires_in: expired ? 0 : 3600, scope: oauthScope });
  }

  function validateUnauthenticated(request) {
    assert.equal(request.headers.get("Authorization"), null);
    assert.equal(request.headers.get("Cookie"), null);
    assert.notEqual(request.redirect, "follow", "MCP OAuth requests must not follow redirects");
  }

  return {
    accessToken(request) {
      const header = request.headers.get("Authorization") ?? "";
      return header.startsWith("Bearer ") ? activeAccess.get(header.slice(7)) : undefined;
    },
    challenge() {
      return new Response(null, { status: 401,
        headers: { "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}", scope="${oauthScope}"` } });
    },
    async authorizationRequest(request) {
      const url = request.url;
      if (![resourceMetadata, authorizationMetadata, tokenEndpoint, registrationEndpoint].includes(url)) return;
      validateUnauthenticated(request);
      if (url === resourceMetadata) {
        assert.equal(request.method, "GET");
        return Response.json({ resource: oauthServer, authorization_servers: [oauthIssuer], scopes_supported: [oauthScope] });
      }
      if (url === authorizationMetadata) {
        assert.equal(request.method, "GET");
        return Response.json({
          issuer: oauthIssuer,
          authorization_endpoint: new URL(oauthAuthorizationPath, oauthIssuer).href,
          token_endpoint: tokenEndpoint,
          registration_endpoint: registrationEndpoint,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      assert.equal(request.method, "POST");
      if (url === registrationEndpoint) {
        const metadata = await request.json();
        assert.equal(metadata.token_endpoint_auth_method, "none");
        const callbackPath = metadata.client_name === "Eldstad personal agent" ? personalOAuthCallbackPath : oauthCallbackPath;
        assert.deepEqual(metadata.redirect_uris, [new URL(callbackPath, appOrigin).href]);
        const clientId = `oauth-fixture-client-${randomUUID()}`;
        registrations.set(clientId, metadata);
        return Response.json({ ...metadata, client_id: clientId }, { status: 201 });
      }

      const form = new URLSearchParams(await request.text());
      const clientId = form.get("client_id");
      const client = registrations.get(clientId);
      assert.ok(client, "the token request uses a client registered with this issuer");
      assert.equal(form.get("resource"), oauthServer);
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(form.get("redirect_uri"), client.redirect_uris[0]);
        const verifier = form.get("code_verifier");
        assert.ok(verifier && verifier.length >= 43);
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        assert.equal(form.get("code"), `fixture-code-${challenge}`, "the exchanged verifier matches the browser challenge");
        if (client.client_name === "Eldstad personal agent") {
          return issueTokens(clientId, { expired: true, refreshed: false });
        }
        redeemed += 1;
        return issueTokens(clientId, { expired: redeemed > 1, refreshed: false, revoked: redeemed === 3 });
      }
      assert.equal(form.get("grant_type"), "refresh_token");
      const refresh = form.get("refresh_token");
      const grant = activeRefresh.get(refresh);
      assert.equal(grant?.clientId, clientId, "each refresh uses the matching, unrotated token");
      activeRefresh.delete(refresh);
      if (grant.revoked) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return issueTokens(clientId, { expired: false, refreshed: true });
    },
  };
}
