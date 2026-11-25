import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import * as oidc from "openid-client";
import { Agent } from "undici";

export type OidcProviderConfig = { issuer: string; clientId: string; clientSecret: string };
export type OidcAuthorization = { state: string; nonce: string; verifier: string };
export type OidcIdentity = { subject: string; email: string; emailVerified?: boolean; name?: string };

const timeoutSeconds = 8;
const maxResponseBytes = 512 * 1024;
const globalIPv6 = ipaddr.IPv6.parse("2000::");

function isPublicAddress(address: string): boolean {
  // IPv4-mapped IPv6 addresses need the same checks as native IPv4 addresses.
  if (!ipaddr.isValid(address)) return false;
  const parsed = ipaddr.process(address);
  return parsed.range() === "unicast" && (!(parsed instanceof ipaddr.IPv6) || parsed.match(globalIPv6, 3));
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  void lookup(hostname, { ...options, all: true }).then((addresses) => {
    const first = addresses[0];
    if (!first || addresses.some(({ address }) => !isPublicAddress(address))) {
      callback(new Error("OpenID Connect endpoints must resolve to public IP addresses."), "");
      return;
    }
    // Return the checked DNS answers directly to the socket connector.
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  }, (error: NodeJS.ErrnoException) => callback(error, ""));
};

const dispatcher = new Agent({ connect: { lookup: publicLookup, timeout: timeoutSeconds * 1_000 } });

function publicHttpsUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.href.includes("#")) {
    throw new Error("OpenID Connect endpoints require HTTPS URLs without credentials or fragments.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || (isIP(hostname) && !isPublicAddress(hostname))) {
    throw new Error("OpenID Connect endpoints require public addresses.");
  }
  return url;
}

export function normalizeOidcIssuer(value: string): string {
  const url = publicHttpsUrl(value.trim());
  if (url.href.includes("?") || decodeURIComponent(url.pathname).split("/").includes(".well-known")) {
    throw new Error("Enter the OpenID Connect issuer URL without query parameters or a discovery document path.");
  }
  return url.href;
}

const providerFetch: oidc.CustomFetch = async (input, options) => {
  const url = publicHttpsUrl(input);
  const body = options.body instanceof Uint8Array ? Uint8Array.from(options.body) : options.body;
  const request = { ...options, body, redirect: "error" as const, dispatcher };
  const response = await globalThis.fetch(url.href, request);
  if (!response.body) return response;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel();
        throw new Error("The OpenID Connect provider response was too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Response(Buffer.concat(chunks, size), response);
};

function metadataEndpoint(value: string | undefined): URL {
  if (typeof value !== "string" || !value) throw new Error("The OpenID Connect provider metadata is missing an endpoint.");
  return publicHttpsUrl(value);
}

const authorizationParameters = ["client_id", "redirect_uri", "response_type", "response_mode", "scope", "state", "nonce",
  "code_challenge", "code_challenge_method", "request", "request_uri"];

export async function discoverOidcProvider(input: OidcProviderConfig): Promise<oidc.Configuration> {
  const issuer = new URL(normalizeOidcIssuer(input.issuer));
  const discovered = await oidc.discovery(issuer, input.clientId, undefined, undefined, {
    [oidc.customFetch]: providerFetch,
    timeout: timeoutSeconds,
  });
  const metadata = discovered.serverMetadata();
  // Require a specific issuer even for providers that also advertise multi-tenant discovery URLs.
  if (normalizeOidcIssuer(metadata.issuer) !== issuer.href) {
    throw new Error("The OpenID Connect discovery issuer does not match the configured issuer.");
  }
  const authorization = metadataEndpoint(metadata.authorization_endpoint);
  const token = metadataEndpoint(metadata.token_endpoint);
  const jwks = metadataEndpoint(metadata.jwks_uri);
  if (authorizationParameters.some((parameter) => authorization.searchParams.has(parameter))) {
    throw new Error("The OpenID Connect authorization endpoint contains reserved parameters.");
  }
  if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256")) {
    throw new Error("The OpenID Connect provider must support PKCE with S256.");
  }

  const methods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
  const method = methods.includes("client_secret_basic") ? "client_secret_basic"
    : methods.includes("client_secret_post") ? "client_secret_post" : undefined;
  if (!method) throw new Error("The OpenID Connect provider must support client-secret authentication.");
  const clientAuth = method === "client_secret_basic" ? oidc.ClientSecretBasic(input.clientSecret) : oidc.ClientSecretPost(input.clientSecret);
  const config = new oidc.Configuration(metadata, input.clientId, { token_endpoint_auth_method: method }, clientAuth);
  config.timeout = timeoutSeconds;
  config[oidc.customFetch] = (url, options) => {
    if (url !== token.href && url !== jwks.href) throw new Error("Unexpected OpenID Connect provider endpoint.");
    return providerFetch(url, options);
  };
  oidc.enableNonRepudiationChecks(config);
  return config;
}

export async function startOidcAuthorization(config: oidc.Configuration, redirectUri: string): Promise<OidcAuthorization & { url: string }> {
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const verifier = oidc.randomPKCECodeVerifier();
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
  return { state, nonce, verifier, url: url.href };
}

export async function finishOidcAuthorization(config: oidc.Configuration, callbackUrl: URL, pending: OidcAuthorization): Promise<OidcIdentity> {
  const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
    expectedState: pending.state,
    expectedNonce: pending.nonce,
    pkceCodeVerifier: pending.verifier,
    idTokenExpected: true,
  });
  const claims = tokens.claims();
  if (!claims || !/^[\x20-\x7e]{1,255}$/.test(claims.sub) || !claims.sub.trim()) {
    throw new Error("The OpenID Connect provider did not return a valid subject.");
  }
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^@\s\p{Cc}\p{Cs}]+@[^@\s\p{Cc}\p{Cs}]+$/u.test(email)) {
    throw new Error("The OpenID Connect provider did not return a usable email address.");
  }
  const name = typeof claims.name === "string"
    ? Array.from(claims.name.replace(/[\p{Cc}\p{Cs}]/gu, "").trim()).slice(0, 80).join("") || undefined : undefined;
  const emailVerified = typeof claims.email_verified === "boolean" ? claims.email_verified : undefined;
  return { subject: claims.sub, email, emailVerified, name };
}
