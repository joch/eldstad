import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  completeMcpOAuth, mcpOAuthCallbackPath, mcpOAuthClientMetadata, mcpOAuthMetadataPath,
  McpOAuthReconnectError, personalMcpOAuthCallbackPath, personalMcpOAuthMetadataPath, refreshMcpOAuth, startMcpOAuth,
} from "./built-in-agent-oauth.js";

const connector = "https://mcp.example.test/mcp";
const resourceMetadata = "https://mcp.example.test/.well-known/oauth-protected-resource/mcp";
const issuer = "https://login.example.test";
const issuerMetadata = issuer + "/.well-known/oauth-authorization-server";
const tokenEndpoint = issuer + "/token";
const origin = "https://eldstad.example.test";
const flowState = "workspace-oauth-state";

function fixture(options: {
  resource?: string;
  authMetadata?: Record<string, unknown>;
  metadataRedirect?: string;
  refreshResponse?: Response;
} = {}) {
  const seen: string[] = [];
  const requests: { url: string; body: URLSearchParams; authorization: string | null }[] = [];
  const registrations: unknown[] = [];
  let authorized = 0;
  const access = {
    signal: AbortSignal.timeout(3_000),
    authorize: async () => { authorized++; },
    transport: (async (input, init) => {
      const request = new Request(input, init);
      seen.push(request.url);
      assert.equal(seen.length, authorized, "every OAuth request rechecks access");
      switch (request.url) {
        case connector:
          assert.equal(request.method, "POST");
          assert.equal(request.headers.has("Authorization"), false);
          assert.equal((await request.json()).method, "server/discover");
          return new Response(null, { status: 401, headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}", scope="customers:read"`,
          } });
        case resourceMetadata:
          if (options.metadataRedirect) return Response.redirect(options.metadataRedirect);
          return Response.json({ resource: options.resource ?? connector, authorization_servers: [issuer], scopes_supported: ["customers:write"] });
        case issuerMetadata:
          return Response.json({
            issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: tokenEndpoint,
            registration_endpoint: issuer + "/register", code_challenge_methods_supported: ["S256"],
            response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
            scopes_supported: ["customers:read", "offline_access"], token_endpoint_auth_methods_supported: ["none"],
            authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
            ...options.authMetadata,
          });
        case issuer + "/register": {
          assert.equal(request.redirect, "error");
          const registration = await request.json();
          registrations.push(registration);
          return Response.json({ ...registration, client_id: "registered-client" }, { status: 201 });
        }
        case tokenEndpoint: {
          assert.equal(request.redirect, "error");
          const body = new URLSearchParams(await request.text());
          requests.push({ url: request.url, body, authorization: request.headers.get("Authorization") });
          if (body.get("grant_type") === "refresh_token") {
            return options.refreshResponse ?? Response.json({ access_token: "access-two", token_type: "Bearer", expires_in: 60 });
          }
          return Response.json({ access_token: "access-one", refresh_token: "refresh-one", token_type: "Bearer",
            expires_in: 60, scope: "customers:read", issuer: "https://unrelated.example.test", id_token: "unneeded-id-token" });
        }
        default: throw new Error(`Unexpected mock request for ${request.url}`);
      }
    }) satisfies typeof fetch,
  };
  return { access, seen, requests, registrations };
}

test("MCP OAuth discovers the protected resource and uses CIMD, S256 and issuer-bound tokens", async () => {
  const { access, seen, requests } = fixture();
  const { authorizationUrl, data } = await startMcpOAuth(connector, origin, flowState, access);
  const url = new URL(authorizationUrl);
  assert.equal(url.origin + url.pathname, issuer + "/authorize");
  assert.deepEqual(seen, [connector, resourceMetadata, issuerMetadata]);
  assert.equal(url.searchParams.get("client_id"), origin + mcpOAuthMetadataPath);
  assert.equal(mcpOAuthClientMetadata(origin).client_id, url.searchParams.get("client_id"));
  assert.deepEqual(mcpOAuthClientMetadata(origin).token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(url.searchParams.get("redirect_uri"), origin + mcpOAuthCallbackPath);
  assert.equal(url.searchParams.get("resource"), connector);
  assert.equal(url.searchParams.get("state"), flowState);
  assert.equal(url.searchParams.get("scope"), "customers:read offline_access");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(data.codeVerifier);
  assert.equal(url.searchParams.get("code_challenge"), createHash("sha256").update(data.codeVerifier).digest("base64url"));

  for (const iss of [undefined, "https://other.example.test", issuer + "/"]) {
    await assert.rejects(completeMcpOAuth(connector, origin, data, { code: "one-time", iss }, access));
  }
  await assert.rejects(completeMcpOAuth(connector + "/other", origin, data, { code: "one-time", iss: issuer }, access), McpOAuthReconnectError);
  assert.equal(requests.length, 0, "issuer and connector mismatches must fail before submitting a code");

  const issuedAfter = Date.now();
  const connected = await completeMcpOAuth(connector, origin, data, { code: "one-time", iss: issuer }, access);
  assert.equal(requests[0].body.get("code"), "one-time");
  assert.equal(requests[0].body.get("code_verifier"), data.codeVerifier);
  assert.equal(requests[0].body.get("client_id"), origin + mcpOAuthMetadataPath);
  assert.equal(requests[0].body.get("resource"), connector);
  assert.ok(connected.expiresAt !== undefined && connected.expiresAt >= issuedAfter + 60_000);
  assert.equal(connected.codeVerifier, undefined);
  assert.deepEqual(connected.tokens, { access_token: "access-one", refresh_token: "refresh-one", token_type: "Bearer",
    scope: "customers:read", issuer });

  const refreshed = await refreshMcpOAuth(connector, origin, connected, access);
  assert.equal(requests[1].body.get("grant_type"), "refresh_token");
  assert.equal(requests[1].body.get("refresh_token"), "refresh-one");
  assert.equal(requests[1].body.get("scope"), null);
  assert.equal(requests[1].body.get("resource"), connector);
  assert.equal(refreshed.tokens?.access_token, "access-two");
  assert.equal(refreshed.tokens?.refresh_token, "refresh-one");
});

test("MCP OAuth supports dynamic registration with a local callback", async () => {
  const { access, registrations, requests } = fixture();
  const developmentOrigin = "http://127.0.0.1:3000";
  const { authorizationUrl, data } = await startMcpOAuth(connector, developmentOrigin, flowState, access);
  assert.equal(new URL(authorizationUrl).searchParams.get("client_id"), "registered-client");
  assert.deepEqual(registrations, [{ client_name: "Eldstad", redirect_uris: [developmentOrigin + mcpOAuthCallbackPath],
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    application_type: "native", scope: "customers:read offline_access" }]);
  await completeMcpOAuth(connector, developmentOrigin, data, { code: "one-time", iss: issuer }, access);
  assert.equal(requests[0].body.get("client_id"), "registered-client");
  assert.equal(requests[0].body.get("redirect_uri"), developmentOrigin + mcpOAuthCallbackPath);
});

test("personal MCP OAuth uses a separate client and binds authorization and refresh to its callback", async () => {
  const { access, requests } = fixture();
  const personal = { ...access, callbackPath: personalMcpOAuthCallbackPath } as const;
  const metadata = mcpOAuthClientMetadata(origin, personalMcpOAuthCallbackPath);
  const { authorizationUrl, data } = await startMcpOAuth(connector, origin, flowState, personal);
  const request = new URL(authorizationUrl);
  assert.equal(metadata.client_name, "Eldstad personal agent");
  assert.equal(metadata.client_id, origin + personalMcpOAuthMetadataPath);
  assert.notEqual(metadata.client_id, mcpOAuthClientMetadata(origin).client_id);
  assert.deepEqual(metadata.redirect_uris, [origin + personalMcpOAuthCallbackPath]);
  assert.equal(request.searchParams.get("client_id"), metadata.client_id);
  assert.equal(request.searchParams.get("redirect_uri"), metadata.redirect_uris[0]);

  const code = { code: "personal-one-time", iss: issuer };
  await assert.rejects(completeMcpOAuth(connector, origin, data, code, access), McpOAuthReconnectError);
  assert.equal(requests.length, 0, "the channel callback cannot exchange a personal code");
  const connected = await completeMcpOAuth(connector, origin, data, code, personal);
  assert.equal(requests[0].body.get("client_id"), metadata.client_id);
  assert.equal(requests[0].body.get("redirect_uri"), metadata.redirect_uris[0]);
  await assert.rejects(refreshMcpOAuth(connector, origin, connected, access), McpOAuthReconnectError);
  assert.equal(requests.length, 1, "the channel client cannot refresh a personal credential");
  const refreshed = await refreshMcpOAuth(connector, origin, connected, personal);
  assert.equal(requests[1].body.get("client_id"), metadata.client_id);
  assert.equal(refreshed.tokens?.access_token, "access-two");

  const channel = await startMcpOAuth(connector, origin, flowState, access);
  await assert.rejects(completeMcpOAuth(connector, origin, channel.data, code, personal), McpOAuthReconnectError);
  assert.equal(requests.length, 2, "the personal callback cannot exchange a channel code");
});

test("MCP OAuth rejects mismatched resources, missing S256, private endpoints and discovery redirects", async () => {
  const wrongResource = fixture({ resource: "https://elsewhere.example.test/mcp" });
  await assert.rejects(startMcpOAuth(connector, origin, flowState, wrongResource.access), /resource does not match/);
  assert.deepEqual(wrongResource.seen, [connector, resourceMetadata]);

  const missingPkce = fixture({ authMetadata: { code_challenge_methods_supported: ["plain"] } });
  await assert.rejects(startMcpOAuth(connector, origin, flowState, missingPkce.access), /PKCE S256/);

  for (const field of ["authorization_endpoint", "token_endpoint"]) {
    const privateEndpoint = fixture({ authMetadata: { [field]: "https://127.0.0.1/private" } });
    await assert.rejects(startMcpOAuth(connector, origin, flowState, privateEndpoint.access), /public addresses/);
    assert.deepEqual(privateEndpoint.seen, [connector, resourceMetadata, issuerMetadata]);
  }

  const redirected = fixture({ metadataRedirect: connector });
  await assert.rejects(startMcpOAuth(connector, origin, flowState, redirected.access), /without redirects/);
  assert.deepEqual(redirected.seen, [connector, resourceMetadata]);
});

test("MCP OAuth refresh distinguishes expired grants from transient service failures", async () => {
  const revoked = fixture({ refreshResponse: Response.json({ error: "invalid_grant" }, { status: 400 }) });
  const { data } = await startMcpOAuth(connector, origin, flowState, revoked.access);
  const connected = await completeMcpOAuth(connector, origin, data, { code: "one-time", iss: issuer }, revoked.access);
  await assert.rejects(refreshMcpOAuth(connector, origin, connected, revoked.access), McpOAuthReconnectError);
  const transient = fixture({ refreshResponse: Response.json({ error: "temporarily_unavailable" }, { status: 503 }) });
  await assert.rejects(refreshMcpOAuth(connector, origin, connected, transient.access),
    (error: unknown) => error instanceof Error && !(error instanceof McpOAuthReconnectError) && /temporarily unavailable/.test(error.message));
});
