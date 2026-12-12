import { agentOAuthConsentScopes, type AgentOAuthConsentResponse, type AgentOAuthConsentScope, type ChatUser } from "@eldstad/protocol";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { agentOAuthAuthorizePath, agentOAuthConsentPagePath, agentOAuthDiscoveryPaths, agentOAuthLoginPath,
  agentOAuthTokenPath, type AgentOAuthProvider } from "./agent-oauth-provider.js";
import { RequestError } from "./request-error.js";
import type { ChatStore } from "./store.js";

const consentPath = "/api/agents/oauth-consent";
const grantsPath = "/api/agents/oauth-grants";
const requestExpired = () => new RequestError(400, "This connection request expired or has already been used. Start again from your MCP client.");
const uuid = { type: "string", format: "uuid" };

type PendingRequest = { signed_query: string; consent_ready: boolean };
type Consent = { request: string; accept: boolean; agentId?: string; scopes?: AgentOAuthConsentScope[] };

function oauthHeaders(request: FastifyRequest) {
  const headers = fromNodeHeaders(request.headers);
  headers.delete("content-length");
  return headers;
}

function providerUrl(request: FastifyRequest, origin: string) {
  const url = new URL(request.routeOptions.url!, origin);
  url.search = new URL(request.url, origin).search;
  return url;
}

function sessionPage(response: Response, origin: string) {
  const location = response.headers.get("location");
  const url = location && response.status >= 300 && response.status < 400 ? URL.parse(location, origin) : null;
  if (url?.origin !== origin || !url.searchParams.has("sig") ||
    (url.pathname !== agentOAuthLoginPath && url.pathname !== agentOAuthConsentPagePath)) return;
  return { signed_query: url.search.slice(1), consent_ready: url.pathname === agentOAuthConsentPagePath };
}

export function registerAgentOAuthRoutes(app: FastifyInstance, pool: Pool, store: ChatStore, provider: AgentOAuthProvider,
  origin: string, requireUser: (request: FastifyRequest) => Promise<ChatUser>) {
  async function savePending(pending: PendingRequest) {
    // An authorization request can be abandoned during sign-in or consent.
    await pool.query(`delete from agent_oauth_requests where expires_at < clock_timestamp()`);
    const { rows: [row] } = await pool.query<{ id: string }>(
      `insert into agent_oauth_requests (signed_query, consent_ready) values ($1, $2) returning id`,
      [pending.signed_query, pending.consent_ready],
    );
    return row.id;
  }

  async function pendingRequest(id: string) {
    const { rows: [pending] } = await pool.query<PendingRequest>(
      `select signed_query, consent_ready from agent_oauth_requests
       where id = $1 and expires_at > clock_timestamp() and used_at is null`, [id],
    );
    if (!pending) throw requestExpired();
    return pending;
  }

  for (const url of agentOAuthDiscoveryPaths) {
    app.get(url, async (request, reply) => reply.send(await provider.handle(new Request(providerUrl(request, origin), {
      method: request.method, headers: oauthHeaders(request),
    }))));
  }

  app.register(async (tokenApi) => {
    tokenApi.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => done(null, body));
    tokenApi.post(agentOAuthTokenPath, async (request, reply) => {
      if (typeof request.body !== "string" || !request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
        return reply.code(400).send({ error: "invalid_request", error_description: "Use application/x-www-form-urlencoded." });
      }
      const headers = oauthHeaders(request);
      headers.delete("cookie");
      return reply.send(await provider.handle(new Request(providerUrl(request, origin), { method: "POST", headers, body: request.body })));
    });
  });

  app.get(agentOAuthAuthorizePath, async (request, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    const headers = oauthHeaders(request);
    try {
      await requireUser(request);
    } catch (error) {
      if (!(error instanceof RequestError) || error.statusCode !== 401) throw error;
      headers.delete("cookie");
    }
    headers.set("Accept", "text/html");
    const response = await provider.handle(new Request(providerUrl(request, origin), { headers }));
    const pending = sessionPage(response, origin);
    if (!pending) return reply.send(response);
    return reply.redirect(`${agentOAuthLoginPath}?request=${await savePending(pending)}`);
  });

  app.get<{ Querystring: { request: string } }>(consentPath, {
    schema: { querystring: { type: "object", additionalProperties: false, required: ["request"], properties: { request: uuid } } },
  }, async (request): Promise<AgentOAuthConsentResponse> => {
    const user = await requireUser(request);
    const id = request.query.request;
    let pending = await pendingRequest(id);
    const headers = oauthHeaders(request);
    if (!pending.consent_ready) {
      const next = sessionPage(await provider.resume(headers, pending.signed_query), origin);
      if (!next) throw requestExpired();
      if (!next.consent_ready) return { signInRequired: true };
      await pool.query(`update agent_oauth_requests set signed_query = $2, consent_ready = true
        where id = $1 and used_at is null and expires_at > clock_timestamp() and not consent_ready`, [id, next.signed_query]);
      pending = await pendingRequest(id);
    }
    const details = await provider.inspect(pending.signed_query, headers);
    const agents = await store.listManagedAgents(user.id);
    const clientUrl = URL.parse(details.clientId);
    return { clientName: details.clientName, ...(clientUrl?.protocol === "https:" && { clientOrigin: clientUrl.origin }),
      scopes: agentOAuthConsentScopes.filter((scope) => details.scopes.includes(scope)
        && !(scope === "threads:reply" && details.scopes.includes("channels:write"))), agents };
  });

  app.post<{ Body: Consent }>(consentPath, {
    schema: { body: {
      type: "object", additionalProperties: false, required: ["request", "accept"],
      properties: { request: uuid, accept: { type: "boolean" }, agentId: uuid,
        scopes: { type: "array", uniqueItems: true, items: { type: "string", enum: agentOAuthConsentScopes } } },
    } },
  }, async (request) => {
    const user = await requireUser(request);
    const { request: id, accept, agentId, scopes = [] } = request.body;
    const pending = await pendingRequest(id);
    if (!pending.consent_ready) throw new RequestError(400, "Complete sign-in before approving this connection.");
    const headers = oauthHeaders(request);
    const details = await provider.inspect(pending.signed_query, headers);
    const operations = scopes.filter((scope) => scope !== "offline_access");
    if (accept && (!agentId || !operations.length || scopes.some((scope) => !details.scopes.includes(scope)))) {
      throw new RequestError(400, "Select a bot and one or more requested permissions.");
    }
    if (!accept && (agentId || scopes.length)) throw new RequestError(400, "Deny this request without granting permissions.");
    const claimed = await pool.query(`update agent_oauth_requests set used_at = clock_timestamp()
      where id = $1 and used_at is null and expires_at > clock_timestamp() and consent_ready`, [id]);
    if (claimed.rowCount !== 1) throw requestExpired();
    const grant = accept ? await store.createAgentOAuthGrant(user.id, { agentId: agentId!.toLowerCase(),
      clientId: details.clientId, clientName: details.clientName, scopes: operations }).catch(async (error: unknown) => {
      await pool.query(`update agent_oauth_requests set used_at = null where id = $1`, [id]);
      throw error;
    }) : undefined;
    try {
      const redirectTo = await provider.consent({ headers, signedQuery: pending.signed_query, accept,
        acceptedScopes: accept ? scopes : undefined, grantId: grant?.id });
      return { redirectTo };
    } catch (error) {
      if (grant) await store.revokeAgentOAuthGrant(user.id, grant.id);
      throw error;
    }
  });

  app.get(grantsPath, async (request) => ({ grants: await store.listAgentOAuthGrants((await requireUser(request)).id) }));
  app.delete<{ Params: { id: string } }>(`${grantsPath}/:id`, {
    schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: uuid } } },
  }, async (request, reply) => {
    await store.revokeAgentOAuthGrant((await requireUser(request)).id, request.params.id);
    return reply.code(204).send();
  });
}
