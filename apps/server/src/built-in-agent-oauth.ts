import {
  checkResourceAllowed, CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization, extractWWWAuthenticateParams, OAuthError, OAuthErrorCode, refreshAuthorization,
  PROTOCOL_VERSION_META_KEY, registerClient, startAuthorization, type AuthorizationServerMetadata, type OAuthClientMetadata, type OAuthTokens,
  type StoredOAuthClientInformation, type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { parseBuiltInAgentUrl, publicAgentFetch } from "./built-in-agent-http.js";

export const mcpOAuthCallbackPath = "/api/workspace/built-in-agent/connector/oauth/callback";
export const mcpOAuthMetadataPath = "/.well-known/eldstad-mcp-client";
export const personalMcpOAuthCallbackPath = "/api/personal-agent/connectors/oauth/callback";
export const personalMcpOAuthMetadataPath = "/.well-known/eldstad-personal-mcp-client";

export type McpOAuthCallbackPath = typeof mcpOAuthCallbackPath | typeof personalMcpOAuthCallbackPath;
type OAuthAccess = { signal: AbortSignal; authorize: () => Promise<void>; transport?: typeof fetch; callbackPath?: McpOAuthCallbackPath };
type ClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

export type McpOAuthState = {
  connectorUrl: string;
  resource: string;
  redirectUri: string;
  metadata: AuthorizationServerMetadata;
  client: StoredOAuthClientInformation;
  codeVerifier?: string;
  tokens?: StoredOAuthTokens;
  expiresAt?: number;
};

export class McpOAuthReconnectError extends Error {
  constructor() {
    super("Reconnect this MCP server to renew its access.");
  }
}

function clientMetadataUrl(origin: string, callbackPath: McpOAuthCallbackPath) {
  return new URL(callbackPath === personalMcpOAuthCallbackPath ? personalMcpOAuthMetadataPath : mcpOAuthMetadataPath, origin).href;
}

function registrationMetadata(origin: string, callbackPath: McpOAuthCallbackPath): OAuthClientMetadata {
  const redirect = new URL(callbackPath, origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname);
  if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && loopback)) {
    throw new Error("MCP OAuth requires an HTTPS Eldstad URL or a loopback development URL.");
  }
  return {
    client_name: callbackPath === personalMcpOAuthCallbackPath ? "Eldstad personal agent" : "Eldstad",
    redirect_uris: [redirect.href],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: loopback ? "native" : "web",
  };
}

export function mcpOAuthClientMetadata(origin: string, callbackPath: McpOAuthCallbackPath = mcpOAuthCallbackPath) {
  return {
    ...registrationMetadata(origin, callbackPath),
    client_id: clientMetadataUrl(origin, callbackPath),
    token_endpoint_auth_methods_supported: ["none"],
  };
}

function oauthFetch(access: OAuthAccess, endpoint?: URL, refreshing = false): typeof fetch {
  const outbound = publicAgentFetch({ ...access, endpoint, maxBytes: 64 * 1024, timeout: 8_000 });
  return async (input, init) => {
    const response = await outbound(input, init);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error("MCP OAuth endpoints must respond without redirects.");
    }
    if (refreshing && response.status === 401) {
      await response.body?.cancel();
      throw new McpOAuthReconnectError();
    }
    if (response.status >= 500 || response.status === 429) {
      await response.body?.cancel();
      throw new Error("The MCP authorization service is temporarily unavailable.");
    }
    return response;
  };
}

function requestedScope(challenge: string | undefined, supported: string[] | undefined, metadata: AuthorizationServerMetadata) {
  const scope = challenge || supported?.join(" ");
  if (!scope) return undefined;
  if (scope.length > 4_096 || !/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(scope)) {
    throw new Error("The MCP server advertised an invalid OAuth scope.");
  }
  const scopes = new Set(scope.split(" "));
  if (metadata.scopes_supported?.includes("offline_access") &&
    (!metadata.grant_types_supported || metadata.grant_types_supported.includes("refresh_token"))) scopes.add("offline_access");
  return [...scopes].join(" ");
}

function supportsPublicClient(metadata: AuthorizationServerMetadata) {
  return !metadata.token_endpoint_auth_methods_supported?.length || metadata.token_endpoint_auth_methods_supported.includes("none");
}

function registrationMethod(metadata: AuthorizationServerMetadata): ClientAuthMethod {
  if (supportsPublicClient(metadata)) return "none";
  if (metadata.token_endpoint_auth_methods_supported?.includes("client_secret_basic")) return "client_secret_basic";
  if (metadata.token_endpoint_auth_methods_supported?.includes("client_secret_post")) return "client_secret_post";
  throw new Error("The authorization server does not support an Eldstad OAuth client type.");
}

function boundOAuthState(url: string, origin: string, data: McpOAuthState, callbackPath: McpOAuthCallbackPath = mcpOAuthCallbackPath) {
  const endpoint = parseBuiltInAgentUrl(url);
  const resource = parseBuiltInAgentUrl(data.resource);
  if (endpoint.href !== data.connectorUrl || new URL(callbackPath, origin).href !== data.redirectUri ||
    !checkResourceAllowed({ requestedResource: endpoint, configuredResource: resource }) ||
    data.client.issuer !== data.metadata.issuer || (data.tokens && data.tokens.issuer !== data.metadata.issuer)) {
    throw new McpOAuthReconnectError();
  }
  parseBuiltInAgentUrl(data.metadata.issuer);
  return parseBuiltInAgentUrl(data.metadata.token_endpoint);
}

function withTokens(data: McpOAuthState, tokens: OAuthTokens): McpOAuthState {
  if (tokens.token_type.toLowerCase() !== "bearer" || !/^[\x21-\x7e]{1,16384}$/.test(tokens.access_token)) {
    throw new Error("The authorization server did not return a supported bearer token.");
  }
  return {
    ...data,
    codeVerifier: undefined,
    expiresAt: tokens.expires_in === undefined ? undefined : Date.now() + 1_000 * Math.max(0, tokens.expires_in),
    tokens: {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      scope: tokens.scope ?? data.tokens?.scope,
      token_type: tokens.token_type,
      issuer: data.metadata.issuer,
    },
  };
}

export async function startMcpOAuth(url: string, origin: string, state: string, access: OAuthAccess):
Promise<{ authorizationUrl: string; data: McpOAuthState }> {
  const callbackPath = access.callbackPath ?? mcpOAuthCallbackPath;
  const publicClient = registrationMetadata(origin, callbackPath);
  const endpoint = parseBuiltInAgentUrl(url);
  const probe = await oauthFetch(access, endpoint)(endpoint, {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2026-07-28" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_INFO_META_KEY]: { name: "Eldstad", version: "0.1.0" },
      [CLIENT_CAPABILITIES_META_KEY]: {},
    } } }),
  });
  const challenge = probe.status === 401 || probe.status === 403 ? extractWWWAuthenticateParams(probe) : {};
  await probe.body?.cancel();
  const fetchFn = oauthFetch(access);
  const protectedResource = await discoverOAuthProtectedResourceMetadata(endpoint, { resourceMetadataUrl: challenge.resourceMetadataUrl }, fetchFn);
  const resource = parseBuiltInAgentUrl(protectedResource.resource);
  if (!checkResourceAllowed({ requestedResource: endpoint, configuredResource: resource })) {
    throw new Error("The advertised OAuth resource does not match the MCP server.");
  }
  const issuer = protectedResource.authorization_servers?.[0];
  if (!issuer) throw new Error("The MCP server has not advertised an OAuth authorization server.");
  const issuerUrl = parseBuiltInAgentUrl(issuer);
  if (issuerUrl.search) throw new Error("The MCP server advertised an invalid OAuth issuer.");
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  if (!metadata?.code_challenge_methods_supported?.includes("S256") || !metadata.response_types_supported.includes("code")) {
    throw new Error("The MCP authorization server must support the OAuth authorization code flow with PKCE S256.");
  }
  parseBuiltInAgentUrl(metadata.authorization_endpoint);
  parseBuiltInAgentUrl(metadata.token_endpoint);
  const redirectUri = new URL(callbackPath, origin).href;
  const scope = requestedScope(challenge.scope, protectedResource.scopes_supported, metadata);
  let client: StoredOAuthClientInformation;
  if (new URL(origin).protocol === "https:" && metadata.client_id_metadata_document_supported && supportsPublicClient(metadata)) {
    client = { client_id: clientMetadataUrl(origin, callbackPath), issuer: metadata.issuer };
  } else {
    if (!metadata.registration_endpoint) throw new Error("The MCP server does not support automatic OAuth client registration.");
    const registration = parseBuiltInAgentUrl(metadata.registration_endpoint);
    const method = registrationMethod(metadata);
    const registered = await registerClient(issuer, {
      metadata,
      clientMetadata: { ...publicClient, token_endpoint_auth_method: method },
      scope,
      fetchFn: oauthFetch(access, registration),
    });
    if (!registered.redirect_uris.includes(redirectUri)) {
      throw new Error("The authorization server did not register Eldstad’s OAuth callback.");
    }
    const registeredMethod = registered.token_endpoint_auth_method ?? method;
    if (registeredMethod !== "none" && ((registeredMethod !== "client_secret_basic" && registeredMethod !== "client_secret_post") ||
      !registered.client_secret)) throw new Error("The authorization server registered an unsupported OAuth client type.");
    client = { client_id: registered.client_id, client_secret: registered.client_secret,
      token_endpoint_auth_method: registeredMethod, issuer: metadata.issuer };
  }
  const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
    metadata, clientInformation: client, redirectUrl: redirectUri, scope, state, resource: protectedResource.resource,
  });
  return { authorizationUrl: authorizationUrl.href,
    data: { connectorUrl: endpoint.href, resource: protectedResource.resource, redirectUri, metadata, client, codeVerifier } };
}

export async function completeMcpOAuth(url: string, origin: string, data: McpOAuthState,
  { code, iss }: { code: string; iss?: string }, access: OAuthAccess): Promise<McpOAuthState> {
  const endpoint = boundOAuthState(url, origin, data, access.callbackPath);
  if (!data.codeVerifier || data.tokens) throw new McpOAuthReconnectError();
  const tokens = await exchangeAuthorization(data.metadata.issuer, {
    metadata: data.metadata, clientInformation: data.client, authorizationCode: code, iss, codeVerifier: data.codeVerifier,
    redirectUri: data.redirectUri, resource: data.resource, fetchFn: oauthFetch(access, endpoint),
  });
  return withTokens(data, tokens);
}

export async function refreshMcpOAuth(url: string, origin: string, data: McpOAuthState, access: OAuthAccess): Promise<McpOAuthState> {
  const endpoint = boundOAuthState(url, origin, data, access.callbackPath);
  const refreshToken = data.tokens?.refresh_token;
  if (!refreshToken) throw new McpOAuthReconnectError();
  try {
    const tokens = await refreshAuthorization(data.metadata.issuer, {
      metadata: data.metadata, clientInformation: data.client, refreshToken, resource: data.resource,
      fetchFn: oauthFetch(access, endpoint, true),
    });
    return withTokens(data, tokens);
  } catch (error) {
    if (error instanceof OAuthError && (error.code === OAuthErrorCode.InvalidGrant || error.code === OAuthErrorCode.InvalidClient ||
      error.code === OAuthErrorCode.UnauthorizedClient || error.code === OAuthErrorCode.InvalidScope ||
      error.code === OAuthErrorCode.InvalidTarget || error.code === "invalid_token")) {
      throw new McpOAuthReconnectError();
    }
    throw error;
  }
}
