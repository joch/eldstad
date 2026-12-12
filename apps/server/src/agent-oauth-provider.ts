import { AsyncLocalStorage } from "node:async_hooks";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { agentOAuthConsentScopes } from "@eldstad/protocol";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import type { Pool } from "pg";
import { z } from "zod";
import { RequestError } from "./request-error.js";

export const agentOAuthLoginPath = "/mcp/connect";
export const agentOAuthConsentPagePath = "/mcp/connect/consent";
export const agentOAuthAuthorizePath = "/api/auth/oauth2/authorize";
export const agentOAuthTokenPath = "/api/auth/oauth2/token";
export const agentOAuthResourceMetadataPath = "/.well-known/oauth-protected-resource/mcp";
const authorizationMetadataPath = "/.well-known/oauth-authorization-server/api/auth";
export const agentOAuthDiscoveryPaths = [
  agentOAuthResourceMetadataPath,
  "/.well-known/oauth-protected-resource",
  authorizationMetadataPath,
  "/api/auth/jwks",
] as const;

export class AgentOAuthAuthenticationError extends RequestError {
  constructor(readonly challenge: string | null) {
    super(401, "This OAuth access token is invalid or expired.");
  }
}

const grantClaim = "eldstad_agent_grant";
const accessClaims = z.object({
  [grantClaim]: z.uuid(), sub: z.string().min(1), client_id: z.string().min(1), scope: z.string(),
  exp: z.number().int().positive(),
});
type Options = {
  pool: Pool;
  origin: string;
  secret: string;
  activeGrant: (grantId: string, ownerId: string, clientId: string) => Promise<{ scopes: readonly string[] }>;
};

function oauthError(error: string, description: string) {
  return Response.json({ error, error_description: description }, {
    status: 400, headers: { "Cache-Control": "no-store" },
  });
}

function hasResource(params: URLSearchParams, resource: string) {
  const resources = params.getAll("resource");
  return resources.length === 1 && resources[0] === resource;
}

export function createAgentOAuthProvider({ pool, origin, secret, activeGrant }: Options) {
  const resource = `${origin}/mcp`;
  const issuer = `${origin}/api/auth`;
  // This is set just around one verified consent call. It never follows a browser session across requests.
  const selectedGrant = new AsyncLocalStorage<string>();
  const auth = betterAuth({
    database: pool,
    baseURL: origin,
    secret,
    advanced: { cookiePrefix: "eldstad", useSecureCookies: origin.startsWith("https:") },
    rateLimit: { enabled: true },
    plugins: [
      jwt(),
      mcp({
        resource, loginPage: agentOAuthLoginPath, consentPage: agentOAuthConsentPagePath,
        scopes: [...agentOAuthConsentScopes], grantTypes: ["authorization_code", "refresh_token"],
        // CIMD clients authenticate with PKCE alone or with an additional signed assertion.
        advertisedMetadata: { token_endpoint_auth_methods_supported: ["none", "private_key_jwt"] },
        accessTokenExpiresIn: 300, refreshTokenExpiresIn: 30 * 24 * 3600, refreshTokenReuseInterval: 0,
        postLogin: {
          page: agentOAuthConsentPagePath,
          shouldRedirect: () => false,
          consentReferenceId: () => selectedGrant.getStore(),
        },
        extensions: [{
          claims: {
            async accessToken({ referenceId, user, client, scopes }) {
              if (referenceId && user) {
                try {
                  const grant = await activeGrant(referenceId, user.id, client.clientId);
                  if (scopes.every((scope) => scope === "offline_access" || grant.scopes.includes(scope))) {
                    return { [grantClaim]: referenceId };
                  }
                } catch (error) {
                  if (!(error instanceof RequestError) || error.statusCode >= 500) throw error;
                }
              }
              throw new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: "The Eldstad bot grant is unavailable." });
            },
          },
        }],
      }),
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],
  });

  const authenticateMcp = requireMcpAuth(auth, (_request, claims) => Response.json(claims), { issuer, resource });

  async function checkedQuery(signedQuery: string) {
    if (signedQuery.length > 16_384 || !await verifyOAuthQueryParams(signedQuery, secret)) {
      throw new RequestError(400, "This connection request expired or is invalid. Start again from the MCP client.");
    }
    const params = new URLSearchParams(signedQuery);
    if (!hasResource(params, resource)) throw new RequestError(400, "This connection request is for a different MCP server.");
    return params;
  }

  async function consentQuery(headers: Headers, signedQuery: string) {
    const params = await checkedQuery(signedQuery);
    const session = await auth.api.getSession({ headers, query: { disableRefresh: true } });
    if (!session) throw new RequestError(401, "Sign in to continue.");
    if (params.get("ba_pl") !== session.session.id) {
      throw new RequestError(400, "This request belongs to a different Eldstad session. Start again from your MCP client.");
    }
    return params;
  }

  async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === agentOAuthAuthorizePath && request.method === "GET") {
      const params = new URL(request.url).searchParams;
      if (!hasResource(params, resource)) return oauthError("invalid_target", "Request the canonical Eldstad MCP resource.");
      if (params.getAll("code_challenge").length !== 1 || !/^[\w-]{43}$/.test(params.get("code_challenge") ?? "")
          || params.getAll("code_challenge_method").length !== 1 || params.get("code_challenge_method") !== "S256") {
        return oauthError("invalid_request", "Eldstad requires PKCE with the S256 challenge method.");
      }
      if (params.get("prompt")?.split(" ").includes("create")) {
        return oauthError("invalid_request", "Use an existing Eldstad account to grant bot access.");
      }
      return auth.handler(request);
    }
    if (path === agentOAuthTokenPath && request.method === "POST") {
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
        return oauthError("invalid_request", "Send a form-encoded OAuth token request.");
      }
      const params = new URLSearchParams(await request.clone().text());
      if (request.headers.has("authorization") || params.has("client_secret")) {
        return oauthError("invalid_client", "Use a public client or a signed client assertion.");
      }
      if (!hasResource(params, resource)) {
        return oauthError("invalid_target", "Request the canonical Eldstad MCP resource.");
      }
      return auth.handler(request);
    }
    if ((request.method === "GET" || request.method === "HEAD") && agentOAuthDiscoveryPaths.some((entry) => entry === path)) {
      const response = await auth.handler(request);
      if (path !== authorizationMetadataPath || request.method !== "GET" || !response.ok) return response;
      // Only advertise public endpoints exposed by Eldstad's HTTP adapter.
      const metadata = await response.json() as Record<string, unknown>;
      for (const field of Object.keys(metadata)) {
        if (field.startsWith("introspection_endpoint") || field.startsWith("revocation_endpoint")) delete metadata[field];
      }
      const headers = new Headers(response.headers);
      headers.delete("Content-Length");
      return Response.json(metadata, { headers });
    }
    return new Response(null, { status: 404 });
  }

  return {
    handle,
    async inspect(signedQuery: string, headers: Headers) {
      const params = await consentQuery(headers, signedQuery);
      const clientId = params.get("client_id");
      const redirectUri = params.get("redirect_uri");
      if (!clientId || !redirectUri) throw new RequestError(400, "This connection request is invalid.");
      const client = await auth.api.getOAuthClientPublic({ headers, query: { client_id: clientId } });
      const name = client.client_name?.replace(/\p{Cc}/gu, "").trim().slice(0, 120);
      return { clientId, clientName: name || clientId, redirectUri, scopes: params.get("scope")?.split(" ").filter(Boolean) ?? [] };
    },
    async resume(headers: Headers, signedQuery: string) {
      const params = await checkedQuery(signedQuery);
      const session = await auth.api.getSession({ headers, query: { disableRefresh: true } });
      if (!session) throw new RequestError(401, "Sign in to continue.");
      // The provider records the creation time in milliseconds in its verified continuation query.
      const issuedAt = Number(params.get("ba_iat"));
      if (Number.isFinite(issuedAt) && issuedAt > 0 && session.session.createdAt.getTime() >= issuedAt) {
        const prompts = params.get("prompt")?.split(" ").filter((prompt) => prompt !== "login") ?? [];
        if (prompts.length) params.set("prompt", prompts.join(" "));
        else params.delete("prompt");
        params.delete("max_age");
      }
      for (const field of ["sig", "exp", "ba_iat", "ba_pl", "ba_param"]) params.delete(field);
      const nextHeaders = new Headers(headers);
      nextHeaders.set("Accept", "text/html");
      // The browser fetched the preview, but this is the server's internal authorization navigation.
      nextHeaders.delete("Sec-Fetch-Mode");
      return handle(new Request(`${origin}${agentOAuthAuthorizePath}?${params}`, { headers: nextHeaders }));
    },
    async consent({ headers, signedQuery, acceptedScopes, grantId, accept }: {
      headers: Headers; signedQuery: string; acceptedScopes?: readonly string[]; grantId?: string; accept: boolean;
    }) {
      const params = await consentQuery(headers, signedQuery);
      if (accept && (!grantId || !acceptedScopes?.some((scope) => scope !== "offline_access"))) {
        throw new RequestError(400, "Choose a bot and at least one permission.");
      }
      const nextHeaders = new Headers(headers);
      nextHeaders.set("Content-Type", "application/json");
      nextHeaders.delete("Content-Length");
      const request = new Request(`${issuer}/oauth2/consent`, {
        method: "POST", headers: nextHeaders,
        body: JSON.stringify({ accept, scope: acceptedScopes?.join(" "), oauth_query: signedQuery }),
      });
      const response = await (grantId ? selectedGrant.run(grantId, () => auth.handler(request)) : auth.handler(request));
      if (!response.ok) throw new RequestError(400, "Eldstad could not complete this connection request.");
      const { url } = await response.json() as { url?: string };
      const redirect = url && URL.parse(url);
      const expected = URL.parse(params.get("redirect_uri") ?? "");
      if (!redirect || !expected || redirect.protocol !== expected.protocol || redirect.host !== expected.host
          || redirect.pathname !== expected.pathname || redirect.hash !== expected.hash || redirect.username || redirect.password) {
        throw new RequestError(400, "The MCP client returned an unexpected destination. Start the connection again.");
      }
      return redirect.href;
    },
    async authenticate(request: Request) {
      const response = await authenticateMcp(request);
      if (!response.ok) throw new AgentOAuthAuthenticationError(response.headers.get("www-authenticate"));
      const claims = accessClaims.safeParse(await response.json());
      if (!claims.success || claims.data.exp * 1000 <= Date.now()) {
        throw new RequestError(401, "This OAuth access token is invalid or expired.");
      }
      return { grantId: claims.data[grantClaim], ownerId: claims.data.sub, clientId: claims.data.client_id,
        scopes: claims.data.scope.split(" ").filter(Boolean), expiresAt: new Date(claims.data.exp * 1000) };
    },
  };
}

export type AgentOAuthProvider = ReturnType<typeof createAgentOAuthProvider>;
