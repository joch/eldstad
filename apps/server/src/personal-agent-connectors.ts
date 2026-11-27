import { randomBytes } from "node:crypto";
import type { ChatUser } from "@eldstad/protocol";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { connectorConfigInput, connectorConnectionInput, connectorEndpoint, connectorUrl,
  oauthCallbackInput, oauthStateDigest, oauthStatusParams, validConnectorAuth } from "./agent-connector-input.js";
import { completeMcpOAuth, McpOAuthReconnectError, mcpOAuthClientMetadata, personalMcpOAuthCallbackPath,
  personalMcpOAuthMetadataPath, startMcpOAuth } from "./built-in-agent-oauth.js";
import { boundMcpOAuthCredentials, decryptMcpOAuth, encryptMcpOAuth } from "./built-in-agent-oauth-credentials.js";
import { discoverBuiltInAgentConnector } from "./built-in-agent-tools.js";
import type { PersonalAgentStore } from "./personal-agent-store.js";
import { RequestError } from "./store.js";

const path = "/api/personal-agent/connectors";
const configInput = z.strictObject({ connectors: connectorConfigInput });
const toolCatalogInput = connectorConnectionInput.refine(validConnectorAuth);
const oauthStartInput = z.strictObject({ url: connectorUrl });
const maxConfigBytes = 128 * 1024;

type ConnectorInput = z.infer<typeof connectorConnectionInput>;
type SavedConnector = Awaited<ReturnType<PersonalAgentStore["personalConnectorCredentials"]>>;

function readInput<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new RequestError(400, message);
  return parsed.data;
}

function savedAuth(saved: SavedConnector): NonNullable<ConnectorInput["auth"]> {
  return saved?.oauth_state ? "oauth" : saved?.token ? "bearer" : "none";
}

function connectorAuth(input: ConnectorInput, saved: SavedConnector): NonNullable<ConnectorInput["auth"]> {
  return input.auth ?? (input.token ? "bearer" : savedAuth(saved));
}

export function registerPersonalAgentConnectorRoutes(
  app: FastifyInstance,
  store: PersonalAgentStore,
  secret: string,
  origin: string,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  async function discover(userId: string, input: ConnectorInput, saved: SavedConnector) {
    const { url, oauthFlowId } = input;
    const auth = connectorAuth(input, saved);
    const expected = saved && ((auth === "bearer" && !input.token) || (auth === "oauth" && !oauthFlowId))
      ? saved : undefined;
    const access = {
      authorize: () => store.requirePersonalConnectorAccess(userId, expected),
      signal: AbortSignal.timeout(12_000),
    };
    try {
      if (auth === "oauth" && !oauthFlowId && !saved?.oauth_state) throw new McpOAuthReconnectError();
      const oauth = auth === "oauth" ? boundMcpOAuthCredentials(
        (change) => store.withPersonalAgentOAuth(
          oauthFlowId ? { userId, url, flowId: oauthFlowId } : { userId, url, revision: saved?.revision }, change,
        ), secret, origin, url, access, personalMcpOAuthCallbackPath,
      ) : undefined;
      const token = auth === "bearer"
        ? input.token ?? (saved?.token ? await symmetricDecrypt({ key: secret, data: saved.token }) : undefined)
        : undefined;
      if (auth === "bearer" && !token) throw new RequestError(422, "Enter a bearer token for this MCP server.");
      return await discoverBuiltInAgentConnector({ url, token, oauth }, access);
    } catch (error) {
      if (error instanceof McpOAuthReconnectError) throw new RequestError(409, "Reconnect this MCP server to continue.");
      if (error instanceof RequestError) throw error;
      throw new RequestError(502, "Could not load tools from the MCP server. Check its URL and credentials.");
    }
  }

  app.get(path, async (request) => ({
    connectors: await store.personalConnectorConfigs((await requireUser(request)).id),
  }));

  app.put(path, { bodyLimit: maxConfigBytes }, async (request) => {
    const { id: userId } = await requireUser(request);
    const { connectors } = readInput(configInput, request.body, "Check the MCP server URLs and credentials.");
    const desired = connectors.map((connector) => ({
      ...connector, url: connectorEndpoint(connector.url), tools: [...new Set(connector.tools)],
    }));
    if (new Set(desired.map(({ url }) => url)).size !== desired.length) {
      throw new RequestError(400, "Add each MCP server only once per agent.");
    }
    await store.requirePersonalConnectorAccess(userId);
    const expectedRevisions = new Map<string, string | null>();
    const settings = await Promise.all(desired.map(async (input) => {
      const saved = await store.personalConnectorCredentials(userId, input.url);
      expectedRevisions.set(input.url, saved?.revision ?? null);
      const auth = connectorAuth(input, saved);
      const unchanged = saved && auth === savedAuth(saved) && !input.token && !input.oauthFlowId
        && (input.tools.length === 0 ? saved.tools.length === 0 : input.tools.every((name) => saved.tools.includes(name)));
      if (!unchanged) {
        const catalog = await discover(userId, input, saved);
        if (!input.tools.length && !catalog.length) throw new RequestError(422, "This MCP server has no supported tools.");
        const allowed = new Set(catalog.filter(({ readOnly }) => readOnly).map(({ name }) => name));
        if (input.tools.some((name) => !allowed.has(name))) {
          throw new RequestError(422, "Select available tools marked read-only before saving.");
        }
      }
      const { token, ...connector } = input;
      return { ...connector, auth, ...(token && { token: await symmetricEncrypt({ key: secret, data: token }) }) };
    }));
    return { connectors: await store.setPersonalConnectors(userId, settings, expectedRevisions) };
  });

  app.post(`${path}/tools`, async (request) => {
    const { id: userId } = await requireUser(request);
    const input = readInput(toolCatalogInput, request.body, "Check the MCP server URL and credentials.");
    const url = connectorEndpoint(input.url);
    const saved = await store.personalConnectorCredentials(userId, url);
    return { tools: await discover(userId, { ...input, url }, saved) };
  });

  app.get(personalMcpOAuthMetadataPath, async () => mcpOAuthClientMetadata(origin, personalMcpOAuthCallbackPath));

  app.post(`${path}/oauth/start`, async (request) => {
    const { id: userId } = await requireUser(request);
    const input = readInput(oauthStartInput, request.body, "Enter an MCP server URL.");
    const url = connectorEndpoint(input.url);
    const authorize = () => store.requirePersonalConnectorAccess(userId);
    await authorize();
    const state = randomBytes(32).toString("base64url");
    let started;
    try {
      started = await startMcpOAuth(url, origin, state, {
        authorize, signal: AbortSignal.timeout(15_000), callbackPath: personalMcpOAuthCallbackPath,
      });
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(422, "Could not start OAuth with this MCP server. Check its URL and OAuth configuration.");
    }
    const flowId = await store.createPersonalOAuthFlow({
      userId, stateDigest: oauthStateDigest(state), url, secret: await encryptMcpOAuth(secret, started.data),
    });
    return { flowId, authorizationUrl: started.authorizationUrl };
  });

  app.get(`${path}/oauth/:flowId`, async (request) => {
    const { id: userId } = await requireUser(request);
    const { flowId } = readInput(oauthStatusParams, request.params, "Choose an OAuth connection.");
    return { status: await store.personalOAuthStatus(userId, flowId) };
  });

  app.get(personalMcpOAuthCallbackPath, async (request, reply) => {
    let claimed: { userId: string; flowId: string } | undefined;
    let connected = false;
    try {
      const { id: userId } = await requireUser(request);
      const input = readInput(oauthCallbackInput, request.query, "The OAuth response is invalid.");
      const flow = await store.claimPersonalOAuthFlow(userId, oauthStateDigest(input.state));
      claimed = { userId, flowId: flow.id };
      if (!input.code || input.error) throw new Error("Consent was not completed.");
      const authorize = () => store.requirePersonalConnectorAccess(userId);
      const data = await completeMcpOAuth(flow.url, origin, await decryptMcpOAuth(secret, flow.secret),
        { code: input.code, iss: input.iss }, {
          authorize, signal: AbortSignal.timeout(15_000), callbackPath: personalMcpOAuthCallbackPath,
        });
      connected = await store.finishPersonalOAuthFlow(userId, flow.id, await encryptMcpOAuth(secret, data));
    } catch {
      if (claimed) await store.finishPersonalOAuthFlow(claimed.userId, claimed.flowId, null).catch(() => {});
    }
    const heading = connected ? "MCP server connected" : "Could not connect the MCP server";
    const detail = connected ? "Return to Eldstad to save your connection."
      : "Return to Eldstad and try connecting again from the same signed-in account.";
    return reply.code(connected ? 200 : 400).headers({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }).type("text/html; charset=utf-8").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${heading}</title><h1>${heading}</h1><p>${detail}</p></html>`);
  });
}
