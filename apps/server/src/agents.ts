import type { AgentChannelSelection, ChatUser, ManagedAgentCredentials, ManagedAgentDirectory } from "@eldstad/protocol";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { checkEventStreamHeaders, createEventStreamFlow, registerAgentEventMcp } from "./agent-event-mcp.js";
import type { AgentEvents } from "./agent-events.js";
import { AgentOAuthAuthenticationError, agentOAuthResourceMetadataPath, type AgentOAuthProvider } from "./agent-oauth-provider.js";
import { availableTools, makeAgentTools, toolAnnotations, toolDescriptor, type PublishAgentTyping } from "./agent-tools.js";
import { RequestError, type AgentPrincipal, type ChatStore } from "./store.js";

type ChannelParams = { channelId: string };
type AgentParams = ChannelParams & { agentId: string };
const collection = "/api/chat/channels/:channelId/agents";
const uuid = { type: "string", format: "uuid" };
const paramsSchema = (properties: Record<string, typeof uuid>) => ({
  type: "object", required: Object.keys(properties), properties, additionalProperties: false,
});
const channelParams = paramsSchema({ channelId: uuid });
const agentParams = paramsSchema({ channelId: uuid, agentId: uuid });
const nameProperty = { type: "string", minLength: 1, maxLength: 80 };
const channelIdsProperty = { type: "array", uniqueItems: true, items: uuid };
const channelSelectionProperties = { channelIds: channelIdsProperty, allPublicChannels: { type: "boolean" } };
const ownerParams = paramsSchema({ agentId: uuid });
const createBody = {
  type: "object", additionalProperties: false, required: ["name"], properties: { name: nameProperty },
};

function agentName(value: string): string {
  const name = value.trim();
  if (!name || /\p{Cc}/u.test(name)) throw new RequestError(400, "Enter a valid agent name.");
  return name;
}

function agentChannelSelection({ channelIds, allPublicChannels = false }: AgentChannelSelection, creating = false) {
  if (!allPublicChannels && (!channelIds || (creating && !channelIds.length))) {
    throw new RequestError(400, creating ? "Select at least one channel or allow all public channels." : "Specify which channels to grant.");
  }
  const selected = (channelIds ?? []).map((id) => id.toLowerCase()).sort();
  if (new Set(selected).size !== selected.length) throw new RequestError(400, "Select each channel once.");
  return { channelIds: selected, allPublicChannels };
}

function channelCredentials({ agent, token }: Omit<ManagedAgentCredentials, "mcpUrl">, channelId: string, mcpUrl: string) {
  return { agent: { id: agent.id, name: agent.name, createdAt: agent.createdAt, revokedAt: agent.revokedAt, channelId }, token, mcpUrl };
}

const errorCodes: Record<number, string> = {
  400: "invalid_input", 401: "unauthenticated", 403: "forbidden", 404: "unavailable", 409: "conflict",
};

function toolError(error: RequestError) {
  return { code: errorCodes[error.statusCode] ?? "request_failed", message: error.message };
}

function mcpChallenge(resourceMetadata: string) {
  return `Bearer realm="Eldstad", resource_metadata="${resourceMetadata}"`;
}

function sendAgentError(reply: FastifyReply, error: unknown, resourceMetadata?: string) {
  if (!(error instanceof RequestError)) throw error;
  if (error.statusCode === 401) {
    const challenge = error instanceof AgentOAuthAuthenticationError ? error.challenge : null;
    reply.header("WWW-Authenticate", challenge ?? (resourceMetadata
      ? mcpChallenge(resourceMetadata)
      : 'Bearer realm="Eldstad"'));
  }
  return reply.code(error.statusCode).send({ error: toolError(error) });
}

export function registerAgentRoutes(
  app: FastifyInstance,
  store: ChatStore,
  origin: string,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  events: AgentEvents,
  oauth: AgentOAuthProvider,
  publishTyping: PublishAgentTyping,
) {
  const mcpUrl = `${origin}/mcp`;
  const resourceMetadata = `${origin}${agentOAuthResourceMetadataPath}`;
  const tools = makeAgentTools(store, origin, publishTyping);
  const expectedHost = new URL(origin);
  const expectedHosts = new Set([expectedHost.host]);
  if (["localhost", "127.0.0.1", "[::1]"].includes(expectedHost.hostname)) {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expectedHosts.add(expectedHost.port ? `${host}:${expectedHost.port}` : host);
    }
  }

  async function authenticate(request: FastifyRequest, allowOAuth = false) {
    const credential = /^(Bearer|DPoP) ([\w.~+/=-]{20,8192})$/i.exec(request.headers.authorization ?? "");
    if (!credential) throw new RequestError(401, "Supply an Eldstad agent credential.");
    const [, scheme, token] = credential;
    const proofBound = scheme.toLowerCase() === "dpop";
    if (!proofBound && (!allowOAuth || token.startsWith("eld_agent_"))) return store.authenticateAgent(token);
    if (!allowOAuth) throw new RequestError(401, "Supply an Eldstad agent credential.");
    const proof = request.headers.dpop;
    return store.authenticateAgentOAuth(await oauth.authenticate(new Request(mcpUrl, {
      method: request.method,
      headers: { Authorization: `${proofBound ? "DPoP" : "Bearer"} ${token}`, ...(typeof proof === "string" && { DPoP: proof }) },
    })));
  }

  app.get<{ Params: ChannelParams }>(collection, { schema: { params: channelParams } }, async (request) => {
    const user = await requireUser(request);
    return { agents: await store.listAgentConnections(user.id, request.params.channelId.toLowerCase()) };
  });
  app.post<{ Params: ChannelParams; Body: { name: string } }>(collection, {
    schema: { params: channelParams, body: createBody },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const channelId = request.params.channelId.toLowerCase();
    const created = await store.createManagedAgent(user.id, agentName(request.body.name), { channelIds: [channelId], allPublicChannels: false });
    return reply.code(201).send(channelCredentials(created, channelId, mcpUrl));
  });
  app.post<{ Params: AgentParams }>(`${collection}/:agentId/rotate`, { schema: { params: agentParams } }, async (request) => {
    const user = await requireUser(request);
    const channelId = request.params.channelId.toLowerCase();
    const issued = await store.rotateManagedAgent(user.id, request.params.agentId.toLowerCase(), channelId);
    return channelCredentials(issued, channelId, mcpUrl);
  });
  app.delete<{ Params: AgentParams }>(`${collection}/:agentId`, { schema: { params: agentParams } }, async (request, reply) => {
    const user = await requireUser(request);
    await store.revokeManagedAgent(user.id, request.params.agentId.toLowerCase(), request.params.channelId.toLowerCase());
    return reply.code(204).send();
  });

  app.get("/api/agents", async (request) => {
    const user = await requireUser(request);
    return { agents: await store.listManagedAgents(user.id), mcpUrl } satisfies ManagedAgentDirectory;
  });
  app.post<{ Body: { name: string } & AgentChannelSelection }>("/api/agents", {
    schema: { body: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: { name: nameProperty, ...channelSelectionProperties },
    } },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const issued = await store.createManagedAgent(user.id, agentName(request.body.name), agentChannelSelection(request.body, true));
    return reply.code(201).send({ ...issued, mcpUrl });
  });
  app.put<{ Params: { agentId: string }; Body: AgentChannelSelection }>("/api/agents/:agentId/channels", {
    schema: { params: ownerParams, body: {
      type: "object", additionalProperties: false, properties: channelSelectionProperties,
    } },
  }, async (request) => {
    const user = await requireUser(request);
    return { agent: await store.setAgentChannels(user.id, request.params.agentId.toLowerCase(), agentChannelSelection(request.body)) };
  });
  app.post<{ Params: { agentId: string } }>("/api/agents/:agentId/rotate", { schema: { params: ownerParams } }, async (request) => {
    const user = await requireUser(request);
    const issued = await store.rotateManagedAgent(user.id, request.params.agentId.toLowerCase());
    return { ...issued, mcpUrl };
  });
  app.delete<{ Params: { agentId: string } }>("/api/agents/:agentId", { schema: { params: ownerParams } }, async (request, reply) => {
    const user = await requireUser(request);
    await store.revokeManagedAgent(user.id, request.params.agentId.toLowerCase());
    return reply.code(204).send();
  });

  app.get("/api/v1/agent/tools", async (request, reply) => {
    try {
      const agent = await authenticate(request);
      return { tools: availableTools(tools, agent).map(toolDescriptor) };
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });
  app.post<{ Params: { name: string } }>("/api/v1/agent/tools/:name", async (request, reply) => {
    try {
      const agent = await authenticate(request);
      const tool = availableTools(tools, agent).find(({ name }) => name === request.params.name);
      if (!tool) throw new RequestError(404, "That Eldstad tool is unavailable.");
      return await tool.invoke(agent, request.body);
    } catch (error) {
      return sendAgentError(reply, error);
    }
  });

  const handler = createMcpHandler(({ authInfo, era }) => {
    const server = new McpServer({ name: "eldstad", version: "0.1.0" });
    // Passed only by the authenticated HTTP adapter below.
    const agent = authInfo?.extra?.agent as AgentPrincipal | undefined;
    if (!agent) return server;
    if (era === "modern" && events.definitions(agent).length) {
      const flow = authInfo?.extra?.eventFlow as ReturnType<typeof createEventStreamFlow> | undefined;
      registerAgentEventMcp(server, events, agent, flow, (error) => app.log.warn(error, "Eldstad MCP event check failed"));
    }
    const catalog = availableTools(tools, agent);
    // Clients can build their next consent request from the current tool list.
    // Let legacy OAuth writers discover posting without granting the operation.
    const upgrade = agent.oauth && agent.scopes.includes("threads:reply") && !agent.scopes.includes("channels:write")
      ? tools.find((tool) => tool.name === "eldstad_post_message") : undefined;
    for (const tool of upgrade ? [...catalog, upgrade] : catalog) {
      server.registerTool(tool.name, {
        // The MCP SDK forwards extensions through _meta. Thread reads share the channel grant.
        _meta: { securitySchemes: [{ type: "oauth2", scopes: tool.scopes.map((scope) =>
          scope === "threads:read" ? "channels:read" : scope) }] },
        description: tool.description, inputSchema: tool.schema, annotations: toolAnnotations(tool),
      }, async (input) => {
        if (tool === upgrade) {
          const challenge = `${mcpChallenge(resourceMetadata)}, error="insufficient_scope", scope="channels:write"`;
          return { isError: true, _meta: { "mcp/www_authenticate": [challenge] },
            content: [{ type: "text", text: "Reconnect and approve posting and replying to start a new conversation." }] };
        }
        try {
          const result = await tool.invoke(agent, input);
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
          if (!(error instanceof RequestError)) {
            app.log.error(error, "Eldstad MCP tool failed");
            return { content: [{ type: "text", text: "Eldstad could not run this tool." }], isError: true };
          }
          const result = { error: toolError(error) };
          // A grant can expire between HTTP authentication and the store operation.
          const challenge = error.statusCode === 401 ? { "mcp/www_authenticate": [mcpChallenge(resourceMetadata)] } : undefined;
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: true,
            _meta: challenge };
        }
      });
    }
    return server;
  }, { maxRequestBodySize: 48 * 1024 });
  app.addHook("preClose", async () => handler.close());
  app.route({
    url: "/mcp",
    method: ["GET", "POST", "DELETE"],
    handler: async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const host = request.headers.host?.toLowerCase();
      const sourceOrigin = request.headers.origin;
      if (!host || !expectedHosts.has(host) || (sourceOrigin !== undefined && sourceOrigin !== origin)) {
        return sendAgentError(reply, new RequestError(403, "This MCP request is for a different origin."));
      }
      try {
        const agent = await authenticate(request, true);
        const headers = fromNodeHeaders(request.headers);
        headers.delete("content-length");
        headers.delete("authorization");
        headers.delete("cookie");
        const mismatch = checkEventStreamHeaders(request.body, headers);
        if (mismatch) return reply.send(mismatch);
        const eventRequest = request.method === "POST" && headers.get("mcp-method") === "events/stream";
        const controller = eventRequest ? new AbortController() : undefined;
        const eventFlow = controller ? createEventStreamFlow(controller) : undefined;
        if (controller) {
          if (reply.raw.destroyed) return;
          reply.raw.once("close", () => controller.abort());
        }
        const response = await handler.fetch(new Request(mcpUrl, {
          method: request.method,
          headers,
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
          signal: controller?.signal,
        }), { authInfo: { token: "", clientId: agent.oauth?.grantId ?? agent.id, scopes: [...agent.scopes], extra: { agent, eventFlow } } });
        return reply.send(eventFlow?.wrap(response) ?? response);
      } catch (error) {
        return sendAgentError(reply, error, resourceMetadata);
      }
    },
  });
}
