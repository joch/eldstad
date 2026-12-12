import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const database = process.env.ELDSTAD_AGENT_OAUTH_TEST_DATABASE_URL;
const origin = new URL(process.env.ELDSTAD_TEST_URL ?? "http://localhost:4178").origin;
const resource = `${origin}/mcp`;
const callback = "http://127.0.0.1:49383/agent-oauth-callback";
const chatGptCallback = "https://chatgpt.com/connector_platform_oauth_redirect";
const metadataPath = "/.well-known/oauth-protected-resource/mcp";
const issuerPath = "/.well-known/oauth-authorization-server/api/auth";
const consentPath = "/api/agents/oauth-consent";
const grantPath = "/api/agents/oauth-grants";
const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";
const allScopes = "mentions:read channels:read threads:reply handoffs:send handoffs:pick_up offline_access";
const skip = !database && "Set ELDSTAD_AGENT_OAUTH_TEST_DATABASE_URL to the disposable demo database.";

async function oauthFixture(t, signingKey) {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(database).hostname), "OAuth test database must be on loopback");
  const { Pool } = createRequire(new URL("../apps/server/package.json", import.meta.url))("pg");
  const pool = new Pool({ connectionString: database });
  t.after(async () => pool.end());
  const clientId = `eldstad-test-${randomUUID()}`;
  await pool.query(`insert into "oauthClient" ("id", "clientId", "name", "redirectUris", "tokenEndpointAuthMethod",
      "applicationType", "grantTypes", "responseTypes", "requirePKCE")
    values ($1, $2, $3, $4::jsonb, 'none', 'native', '["authorization_code","refresh_token"]'::jsonb, '["code"]'::jsonb, true)`,
  [randomUUID(), clientId, "Local MCP test client", JSON.stringify([callback])]);
  if (signingKey) {
    await pool.query(`update "oauthClient" set "tokenEndpointAuthMethod" = 'private_key_jwt',
      "applicationType" = 'web', "redirectUris" = $2::jsonb, jwks = $3 where "clientId" = $1`,
    [clientId, JSON.stringify([chatGptCallback]), JSON.stringify({ keys: [signingKey] })]);
  }
  await pool.query(`insert into "oauthResource" (id, identifier, name) values ($1, $2, 'Eldstad MCP') on conflict (identifier) do nothing`,
    [randomUUID(), resource]);
  await pool.query(`insert into "oauthClientResource" (id, "clientId", "resourceId") values ($1, $2, $3)`,
    [randomUUID(), clientId, resource]);

  const [owner, member] = await signInDemo();
  const { channel } = await json("/api/chat/channels", { method: "POST", cookie: owner,
    body: { name: `oauth-${randomUUID().slice(0, 8)}`, visibility: "workspace" } }, 201);
  async function bot(label, cookie = owner) {
    return json("/api/agents", { method: "POST", cookie, body: { name: label, channelIds: [channel.id] } }, 201);
  }
  async function post(body, agent) {
    const text = agent ? `@${agent.name} ${body}` : body;
    const { message } = await json(`/api/chat/messages?channelId=${channel.id}`, { method: "POST", cookie: member,
      body: { body: text, threadId: null, idempotencyKey: randomUUID(),
        ...(agent && { references: [{ kind: "agent", id: agent.id, start: 0, end: agent.name.length + 1 }] }) } });
    return message;
  }
  return { clientId, owner, member, channel, bot, post, pool };
}

async function authorize(clientId, { cookie, prompt, scope = allScopes, redirectUri = callback } = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomUUID();
  const qs = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope, state,
    resource, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    ...(prompt && { prompt }),
  });
  const { statusCode, location, body } = await authorizationNavigation(qs, cookie);
  assert.equal(statusCode, 302, body);
  const next = new URL(location, origin);
  assert.equal(next.origin + next.pathname, `${origin}/mcp/connect`);
  const id = next.searchParams.get("request");
  assert.match(id ?? "", /^[\da-f-]{36}$/);
  return { id, state, verifier };
}

async function authorizationNavigation(qs, cookie) {
  const url = new URL(`/api/auth/oauth2/authorize?${qs}`, origin);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  // Node fetch overwrites Sec-Fetch-Mode. Send the headers a browser sends on navigation.
  const response = await new Promise((resolve, reject) => {
    const req = send(url, { signal: AbortSignal.timeout(5000),
      headers: { Accept: "text/html", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", ...(cookie && { Cookie: cookie }) },
    }, resolve);
    req.on("error", reject);
    req.end();
  });
  let body = "";
  for await (const chunk of response.setEncoding("utf8")) body += chunk;
  return { statusCode: response.statusCode, location: response.headers.location, body };
}

function tokenExchange(clientId, input, proof) {
  return fetch(`${origin}/api/auth/oauth2/token`, { method: "POST", redirect: "error",
    ...(proof && { headers: { DPoP: proof } }),
    body: new URLSearchParams({ client_id: clientId, resource, ...input }) });
}

function mcp(token, method, params, name, proof) {
  return fetch(resource, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), headers: {
    ...(token && { Authorization: `${proof ? "DPoP" : "Bearer"} ${token}` }), ...(proof && { DPoP: proof }),
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": version, "Mcp-Method": method, ...(name && { "Mcp-Name": name }),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params: { ...params, _meta: {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": { name: "eldstad-oauth-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
  } } }) });
}

async function* frames(response) {
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  let tail = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const chunks = (tail + chunk).split(/\r?\n\r?\n/);
    tail = chunks.pop();
    for (const frame of chunks) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart()).join("\n");
      if (data) yield JSON.parse(data);
    }
  }
}

async function exchange(token, method, params, name, proof) {
  const response = await mcp(token, method, params, name, proof);
  if (response.headers.get("content-type")?.startsWith("application/json")) return response.json();
  for await (const value of frames(response)) return value;
  assert.fail(`MCP returned no ${method} result.`);
}

test("MCP OAuth discovery, signed-out authorization, scoped tools, refresh and stream revocation", { skip }, async (t) => {
  const { clientId, owner, member, channel, bot, post } = await oauthFixture(t);
  const chosen = await bot("OAuth demo bot");
  const other = await bot("Other OAuth bot");
  const teammateBot = await bot("Teammate’s OAuth bot", member);
  const denied = await mcp(undefined, "server/discover", {});
  assert.equal(denied.status, 401);
  assert.ok(denied.headers.get("www-authenticate")?.includes(`${origin}${metadataPath}`));
  const metadata = await json(metadataPath);
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [`${origin}/api/auth`]);
  const issuer = await json(issuerPath);
  assert.equal(issuer.authorization_endpoint, `${origin}/api/auth/oauth2/authorize`);
  assert.equal(issuer.client_id_metadata_document_supported, true);
  assert.ok(issuer.code_challenge_methods_supported.includes("S256"));
  assert.equal(issuer.issuer, metadata.authorization_servers[0]);
  assert.equal(issuer.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(issuer.token_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);
  assert.equal(issuer.registration_endpoint, undefined);
  assert.equal(issuer.introspection_endpoint, undefined);
  assert.equal(issuer.revocation_endpoint, undefined);

  const { id, verifier, state } = await authorize(clientId);
  const consent = `${consentPath}?request=${id}`;
  const page = await request(`/mcp/connect?request=${id}`, { headers: { Accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await request(consent)).status, 401);
  const response = await request(consent, { cookie: owner });
  assert.equal(response.status, 200, await (response.status === 200 ? "" : response.text()));
  const preview = await response.json();
  assert.equal(preview.clientName, "Local MCP test client");
  assert.deepEqual(new Set(preview.scopes), new Set(allScopes.split(" ")));
  assert.ok(preview.agents.some(({ id: agentId }) => agentId === chosen.agent.id));
  assert.ok(!preview.agents.some(({ id: agentId }) => agentId === teammateBot.agent.id));

  const scopes = ["mentions:read", "threads:reply", "offline_access"];
  const approve = (agentId, status) => json(consentPath, { method: "POST", cookie: owner,
    body: { request: id, accept: true, agentId, scopes } }, status);
  await approve(teammateBot.agent.id, 404);
  const approved = await approve(chosen.agent.id, 200);
  const redirect = new URL(approved.redirectTo);
  assert.equal(redirect.origin + redirect.pathname, callback);
  assert.equal(redirect.searchParams.get("iss"), issuer.issuer);
  assert.equal(redirect.searchParams.get("state"), state);
  const code = redirect.searchParams.get("code");
  assert.ok(code);
  await approve(chosen.agent.id, 400);
  const exchangeCode = { grant_type: "authorization_code", code, redirect_uri: callback, code_verifier: verifier };
  assert.equal((await tokenExchange(clientId, { ...exchangeCode, resource: `${origin}/api/chat` })).status, 400);
  const issued = await tokenExchange(clientId, exchangeCode);
  assert.equal(issued.status, 200, await (issued.status === 200 ? "" : issued.text()));
  const tokens = await issued.json();
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.deepEqual(new Set(tokens.scope.split(" ")), new Set(scopes));

  const { grants } = await json(grantPath, { cookie: owner });
  const grant = grants.find(({ agentId }) => agentId === chosen.agent.id);
  assert.deepEqual(new Set(grant.scopes), new Set(["mentions:read", "threads:reply"]));
  assert.equal((await request(`${grantPath}/${grant.id}`, { method: "DELETE", cookie: member })).status, 404);
  assert.equal((await request("/api/v1/agent/tools", { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status, 401);
  const catalog = await exchange(tokens.access_token, "events/list", {});
  assert.deepEqual(catalog.result?.events.map(({ name }) => name), ["agent.mentioned"]);
  const tools = await exchange(tokens.access_token, "tools/list", {});
  assert.deepEqual(tools.result?.tools.map(({ name }) => name), ["eldstad_reply_to_thread", "eldstad_set_thread_working", "eldstad_post_message"]);
  const deniedMessage = await exchange(tokens.access_token, "events/stream", { name: "message.created", arguments: { channelId: channel.id } }, "message.created");
  assert.equal(deniedMessage.error?.code, -32024);

  // The separate static credential can be revoked without disconnecting the OAuth bot.
  assert.equal((await request(`/api/agents/${chosen.agent.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await mcp(chosen.token, "tools/list", {})).status, 401);
  const refreshed = await tokenExchange(clientId, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200, await (refreshed.status === 200 ? "" : refreshed.text()));
  const current = await refreshed.json();
  assert.ok(current.refresh_token && current.refresh_token !== tokens.refresh_token);
  const blocked = await exchange(current.access_token, "tools/call", { name: "eldstad_post_message",
    arguments: { channelId: channel.id, body: "Blocked after refresh", idempotencyKey: randomUUID() } }, "eldstad_post_message");
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result._meta["mcp/www_authenticate"][0], /error="insufficient_scope"/);
  const watch = await mcp(current.access_token, "events/stream", { name: "agent.mentioned", cursor: null }, "agent.mentioned");
  const stream = frames(watch);
  t.after(async () => stream.return());
  assert.equal((await stream.next()).value.method, "notifications/events/active");
  await post("A mention for another identity.", other.agent);
  const mention = await post("Please reply using OAuth.", chosen.agent);
  const delivered = (await stream.next()).value;
  assert.equal(delivered.method, "notifications/events/event");
  assert.equal(delivered.params.data.messageId, mention.id);
  const working = await exchange(current.access_token, "tools/call", { name: "eldstad_set_thread_working",
    arguments: { threadRef: mention.id, active: true } }, "eldstad_set_thread_working");
  assert.deepEqual(working.result?.structuredContent, { accepted: true });
  const answer = await exchange(current.access_token, "tools/call", { name: "eldstad_reply_to_thread",
    arguments: { threadRef: mention.id, body: "OAuth reply", idempotencyKey: randomUUID() } }, "eldstad_reply_to_thread");
  assert.equal(answer.result?.structuredContent.message.author.id, chosen.agent.id);

  assert.equal((await request(`${grantPath}/${grant.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await stream.next()).value.method, "notifications/events/terminated");
  assert.equal((await mcp(current.access_token, "tools/list", {})).status, 401);
  assert.equal((await tokenExchange(clientId, { grant_type: "refresh_token", refresh_token: current.refresh_token })).status, 400);
  assert.equal((await tokenExchange(clientId, exchangeCode)).status, 400);
});

test("MCP OAuth binds consent to the authorizing browser session and the requested operations", { skip }, async (t) => {
  const { clientId, owner, member, bot } = await oauthFixture(t);
  const { agent } = await bot("Consent check");
  const pending = await authorize(clientId, { cookie: owner, scope: "channels:read" });
  const preview = await json(`${consentPath}?request=${pending.id}`, { cookie: owner });
  assert.deepEqual(preview.scopes, ["channels:read"]);
  await json(consentPath, { method: "POST", cookie: owner,
    body: { request: pending.id, accept: true, agentId: agent.id, scopes: ["threads:reply"] } }, 400);
  assert.equal((await request(`${consentPath}?request=${pending.id}`, { cookie: member })).status, 400);
  const wrongSession = await json(consentPath, { method: "POST", cookie: member,
    body: { request: pending.id, accept: false } }, 400);
  assert.match(wrongSession.message, /session/i);

  const refused = await json(consentPath, { method: "POST", cookie: owner, body: { request: pending.id, accept: false } });
  const refusedUrl = new URL(refused.redirectTo);
  assert.equal(refusedUrl.searchParams.get("iss"), `${origin}/api/auth`);
  assert.equal(refusedUrl.searchParams.get("error"), "access_denied");
  assert.equal(refusedUrl.searchParams.get("state"), pending.state);
});

test("read-only OAuth with proof-bound tokens grants history without mentions, write tools or refresh", { skip }, async (t) => {
  const { clientId, owner, channel, bot, post } = await oauthFixture(t);
  const { agent } = await bot("Read-only bot");
  const { id, verifier } = await authorize(clientId, { cookie: owner, scope: "channels:read" });
  const { redirectTo } = await json(consentPath, { method: "POST", cookie: owner,
    body: { request: id, accept: true, agentId: agent.id, scopes: ["channels:read"] } });
  const code = new URL(redirectTo).searchParams.get("code");
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const encoded = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  function proof(htu, token) {
    const header = encoded({ typ: "dpop+jwt", alg: "ES256", jwk: publicKey.export({ format: "jwk" }) });
    const claims = encoded({ htm: "POST", htu, iat: Math.floor(Date.now() / 1000), jti: randomUUID(),
      ...(token && { ath: createHash("sha256").update(token).digest("base64url") }) });
    const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return `${header}.${claims}.${signature}`;
  }
  const response = await tokenExchange(clientId, { grant_type: "authorization_code", code, redirect_uri: callback, code_verifier: verifier },
    proof(`${origin}/api/auth/oauth2/token`));
  assert.equal(response.status, 200, await (response.status === 200 ? "" : response.text()));
  const tokens = await response.json();
  assert.equal(tokens.token_type.toLowerCase(), "dpop");
  assert.equal(tokens.refresh_token, undefined);
  const token = tokens.access_token;
  assert.equal((await mcp(token, "tools/list", {})).status, 401);
  const listingProof = proof(resource, token);
  const tools = await exchange(token, "tools/list", {}, undefined, listingProof);
  for (const tool of tools.result.tools) {
    assert.deepEqual(tool._meta?.securitySchemes, [{ type: "oauth2", scopes: ["channels:read"] }]);
  }
  assert.deepEqual(new Set(tools.result?.tools.map(({ name }) => name)), new Set([
    "eldstad_read_channel_history", "eldstad_read_thread", "eldstad_list_thread_participants",
  ]));
  const denied = await exchange(token, "tools/call", { name: "eldstad_post_message", arguments: {
    channelId: channel.id, body: "Blocked", idempotencyKey: randomUUID(),
  } }, "eldstad_post_message", proof(resource, token));
  assert.ok(denied.error || denied.result?.isError);
  const replay = await mcp(token, "tools/list", {}, undefined, listingProof);
  assert.equal(replay.status, 401);
  assert.match(replay.headers.get("www-authenticate") ?? "", /^DPoP\b/);
  const catalog = await exchange(token, "events/list", {}, undefined, proof(resource, token));
  assert.deepEqual(catalog.result?.events.map(({ name }) => name), ["message.created"]);
  const message = await post("Public test context for the read-only grant.");
  const history = await exchange(token, "tools/call", { name: "eldstad_read_channel_history", arguments: { channelId: channel.id } },
    "eldstad_read_channel_history", proof(resource, token));
  assert.equal(history.result?.structuredContent.messages.at(-1)?.id, message.id);
});

// Exercise the signed method preferred by ChatGPT without sending a code to
// its callback. The disposable client has a local key instead of OpenAI's JWKS.
test("signed MCP client connects with PKCE and a read-only channel grant", { skip }, async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: randomUUID() };
  const { clientId, owner, channel, bot } = await oauthFixture(t, key);
  const { agent } = await bot("Release reader");
  assert.equal((await json("/api/agents", { cookie: owner })).mcpUrl, resource);
  const params = new URLSearchParams({ client_id: clientId, response_type: "code", scope: "channels:read", resource,
    redirect_uri: `${chatGptCallback}/`, state: randomUUID(), code_challenge_method: "S256",
    code_challenge: randomBytes(32).toString("base64url") });
  const mismatch = await authorizationNavigation(params);
  assert.equal(mismatch.statusCode, 302);
  const localError = new URL(mismatch.location, origin);
  assert.equal(localError.origin, origin);
  assert.equal(localError.searchParams.get("error"), "invalid_redirect");
  params.set("redirect_uri", chatGptCallback);
  params.delete("code_challenge");
  assert.equal((await authorizationNavigation(params)).statusCode, 400);

  const { id, verifier, state } = await authorize(clientId, {
    cookie: owner, scope: "channels:read", redirectUri: chatGptCallback,
  });
  const { redirectTo } = await json(consentPath, { method: "POST", cookie: owner,
    body: { request: id, accept: true, agentId: agent.id, scopes: ["channels:read"] } });
  const redirect = new URL(redirectTo);
  assert.equal(redirect.origin + redirect.pathname, chatGptCallback);
  assert.equal(redirect.searchParams.get("iss"), `${origin}/api/auth`);
  assert.equal(redirect.searchParams.get("state"), state);
  const input = { grant_type: "authorization_code", code: redirect.searchParams.get("code"),
    code_verifier: verifier, redirect_uri: chatGptCallback };
  assert.equal((await tokenExchange(clientId, { ...input, client_secret: "unused" })).status, 400);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "RS256", kid: key.kid, typ: "JWT" });
  const claims = encode({ iss: clientId, sub: clientId, aud: `${origin}/api/auth`, iat, exp: iat + 60, jti: randomUUID() });
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), privateKey).toString("base64url");
  const response = await tokenExchange(clientId, { ...input,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: `${header}.${claims}.${signature}` });
  assert.equal(response.status, 200);
  const { access_token: token, expires_in: expiry, scope } = await response.json();
  assert.ok(expiry > 0 && expiry <= 300);
  assert.equal(scope, "channels:read");
  const name = "eldstad_read_channel_history";
  const history = (channelId) => exchange(token, "tools/call", { name, arguments: { channelId } }, name);
  assert.ok((await history(channel.id)).result.structuredContent.messages);
  await json(`/api/agents/${agent.id}/channels`, { method: "PUT", cookie: owner, body: { channelIds: [] } });
  assert.equal((await history(channel.id)).result.isError, true);
});

test("one OAuth write permission covers posting and replying without granting history", { skip }, async (t) => {
  const { clientId, owner, channel, bot } = await oauthFixture(t);
  const { agent } = await bot("Channel writer");
  const accessPath = `/api/agents/${agent.id}/channels`;
  const broad = await json(accessPath, { method: "PUT", cookie: owner, body: { allPublicChannels: true, channelIds: [] } });
  const { id, verifier } = await authorize(clientId, { cookie: owner, scope: "channels:write threads:reply channels:read" });
  const preview = await json(`${consentPath}?request=${id}`, { cookie: owner });
  assert.deepEqual(preview.scopes, ["channels:read", "channels:write"]);
  const { redirectTo } = await json(consentPath, { method: "POST", cookie: owner,
    body: { request: id, accept: true, agentId: agent.id, scopes: ["channels:write"] } });
  const code = new URL(redirectTo).searchParams.get("code");
  const response = await tokenExchange(clientId, { grant_type: "authorization_code", code, redirect_uri: callback, code_verifier: verifier });
  assert.equal(response.status, 200);
  const { access_token: token } = await response.json();
  const { result } = await exchange(token, "tools/list", {});
  assert.deepEqual(result.tools.map(({ name }) => name), ["eldstad_post_message", "eldstad_reply_to_thread", "eldstad_set_thread_working"]);
  for (const tool of result.tools) assert.deepEqual(tool._meta.securitySchemes, [{ type: "oauth2", scopes: ["channels:write"] }]);
  const call = async (name, args) => (await exchange(token, "tools/call", { name, arguments: args }, name)).result.structuredContent;
  const args = { channelId: channel.id, body: "First post", idempotencyKey: randomUUID() };
  const before = await json(grantPath, { cookie: owner });
  const root = await call("eldstad_post_message", args);
  assert.equal(root.error, undefined);
  assert.equal(root.message.author.id, agent.id);
  assert.equal(root.threadUrl, `${origin}/threads/${root.message.id}`);
  const reply = await call("eldstad_reply_to_thread", { threadRef: root.threadUrl, body: "Follow-up", idempotencyKey: randomUUID() });
  assert.equal(reply.message.threadId, root.message.id);
  assert.deepEqual(await json(grantPath, { cookie: owner }), before);
  const { agents } = await json("/api/agents", { cookie: owner });
  assert.deepEqual(agents.find((entry) => entry.id === agent.id), broad.agent);
  await json(accessPath, { method: "PUT", cookie: owner, body: { allPublicChannels: false, channelIds: [] } });
  assert.equal((await call("eldstad_post_message", args)).error.code, "unavailable");
});

test("legacy static credentials keep reply-only writes across rotation", { skip }, async (t) => {
  const { owner, bot, pool, post } = await oauthFixture(t);
  const { agent, token } = await bot("Legacy writer");
  await pool.query("update agents set scopes = array['threads:reply', 'channels:read'] where id = $1", [agent.id]);
  const root = await post("Legacy thread");
  async function check(credential) {
    const { result } = await exchange(credential, "tools/list", {});
    assert.ok(!result.tools.some(({ name }) => name === "eldstad_post_message"));
    const name = "eldstad_reply_to_thread";
    const reply = await exchange(credential, "tools/call", { name, arguments: {
      threadRef: root.id, body: "Still allowed", idempotencyKey: randomUUID(),
    } }, name);
    assert.equal(reply.result.structuredContent.message.threadId, root.id);
  }
  await check(token);
  const rotated = await json(`/api/agents/${agent.id}/rotate`, { method: "POST", cookie: owner, body: {} });
  await check(rotated.token);
});

test("reply-only OAuth can discover posting and request an explicit upgrade for the same bot", { skip }, async (t) => {
  const { clientId, owner, channel, bot, pool } = await oauthFixture(t);
  const { agent } = await bot("Legacy OAuth writer");
  const legacy = ["channels:read", "threads:reply", "handoffs:send", "handoffs:pick_up"];
  const consent = (id, scopes, status = 200) => json(consentPath, { method: "POST", cookie: owner,
    body: { request: id, accept: true, agentId: agent.id, scopes } }, status);
  async function connect({ id, verifier }, scopes) {
    const { redirectTo } = await consent(id, scopes);
    const code = new URL(redirectTo).searchParams.get("code");
    const response = await tokenExchange(clientId, { grant_type: "authorization_code", code, redirect_uri: callback, code_verifier: verifier });
    assert.equal(response.status, 200);
    return (await response.json()).access_token;
  }
  const first = await authorize(clientId, { cookie: owner, scope: legacy.join(" ") });
  const preview = (id) => json(`${consentPath}?request=${id}`, { cookie: owner });
  assert.deepEqual((await preview(first.id)).scopes, legacy);
  await consent(first.id, ["channels:write"], 400);
  const original = await connect(first, legacy);
  const grants = async () => (await json(grantPath, { cookie: owner })).grants.filter((grant) => grant.agentId === agent.id);
  const [initial] = await grants();
  assert.deepEqual(initial.scopes, legacy);
  const name = "eldstad_post_message";
  const args = { channelId: channel.id, body: "New conversation", idempotencyKey: randomUUID() };
  const send = async (token) => (await exchange(token, "tools/call", { name, arguments: args }, name)).result;
  const count = async () => (await pool.query("select id from messages where agent_id = $1", [agent.id])).rowCount;
  const { tools } = (await exchange(original, "tools/list", {})).result;
  const post = tools.find((tool) => tool.name === name);
  assert.ok(post, "a legacy client must be able to discover the new write scope");
  assert.deepEqual(post._meta.securitySchemes, [{ type: "oauth2", scopes: ["channels:write"] }]);
  const blocked = await send(original);
  assert.equal(blocked.isError, true);
  const [challenge] = blocked._meta["mcp/www_authenticate"];
  assert.ok(challenge.includes(`resource_metadata="${origin}${metadataPath}"`));
  assert.match(challenge, /error="insufficient_scope"/);
  assert.match(challenge, /scope="channels:write"/);
  assert.equal(await count(), 0);

  const requested = [...new Set(tools.flatMap((tool) => tool._meta.securitySchemes[0].scopes))];
  const reconnect = () => authorize(clientId, { cookie: owner, prompt: "consent", scope: requested.join(" ") });
  const declined = await reconnect();
  const offered = (await preview(declined.id)).scopes;
  assert.deepEqual(offered, ["channels:read", "channels:write", "handoffs:send", "handoffs:pick_up"]);
  await json(consentPath, { method: "POST", cookie: owner, body: { request: declined.id, accept: false } });
  assert.equal((await send(original)).isError, true);
  assert.deepEqual(await grants(), [initial]);
  const upgraded = await connect(await reconnect(), offered);
  assert.deepEqual((await grants()).find((grant) => grant.id === initial.id), initial);
  assert.equal((await send(original)).isError, true);
  await json(`/api/agents/${agent.id}/channels`, { method: "PUT", cookie: owner, body: { channelIds: [] } });
  const unavailable = await send(upgraded);
  assert.equal(unavailable.structuredContent.error.code, "unavailable");
  assert.equal(unavailable._meta?.["mcp/www_authenticate"], undefined);
  assert.equal(await count(), 0);
  await json(`/api/agents/${agent.id}/channels`, { method: "PUT", cookie: owner, body: { channelIds: [channel.id] } });
  const created = (await send(upgraded)).structuredContent;
  assert.equal(created.message.author.id, agent.id);
  assert.equal((await send(upgraded)).structuredContent.message.id, created.message.id);
  assert.equal(await count(), 1);
});
