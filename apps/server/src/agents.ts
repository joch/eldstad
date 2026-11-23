import type { ChatUser } from "@eldstad/protocol";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { availableTools, makeAgentTools, toolAnnotations, toolDescriptor } from "./agent-tools.js";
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
const createBody = {
  type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 80 } },
};

const errorCodes: Record<number, string> = {
  400: "invalid_input", 401: "unauthenticated", 403: "forbidden", 404: "unavailable", 409: "conflict",
};

function toolError(error: RequestError) {
  return { code: errorCodes[error.statusCode] ?? "request_failed", message: error.message };
}

function sendAgentError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof RequestError)) throw error;
  if (error.statusCode === 401) reply.header("WWW-Authenticate", 'Bearer realm="Eldstad"');
  return reply.code(error.statusCode).send({ error: toolError(error) });
}

export function registerAgentRoutes(
  app: FastifyInstance,
  store: ChatStore,
  origin: string,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  const mcpUrl = `${origin}/mcp`;
  const tools = makeAgentTools(store, origin);
  const expectedHost = new URL(origin);
  const expectedHosts = new Set([expectedHost.host]);
  if (["localhost", "127.0.0.1", "[::1]"].includes(expectedHost.hostname)) {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expectedHosts.add(expectedHost.port ? `${host}:${expectedHost.port}` : host);
    }
  }

  async function authenticate(request: FastifyRequest) {
    const bearer = /^Bearer ([\w-]{20,256})$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!bearer) throw new RequestError(401, "Supply an Eldstad agent credential.");
    return store.authenticateAgent(bearer);
  }

  app.get<{ Params: ChannelParams }>(collection, { schema: { params: channelParams } }, async (request) => {
    const user = await requireUser(request);
    return { agents: await store.listAgentConnections(user.id, request.params.channelId.toLowerCase()) };
  });
  app.post<{ Params: ChannelParams; Body: { name: string } }>(collection, {
    schema: { params: channelParams, body: createBody },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const name = request.body.name.trim();
    if (!name || /\p{Cc}/u.test(name)) throw new RequestError(400, "Enter a valid agent name.");
    const created = await store.createAgentConnection(user.id, request.params.channelId.toLowerCase(), name);
    return reply.code(201).send({ ...created, mcpUrl });
  });
  app.post<{ Params: AgentParams }>(`${collection}/:agentId/rotate`, { schema: { params: agentParams } }, async (request) => {
    const user = await requireUser(request);
    const issued = await store.rotateAgentConnection(user.id, request.params.channelId.toLowerCase(), request.params.agentId.toLowerCase());
    return { ...issued, mcpUrl };
  });
  app.delete<{ Params: AgentParams }>(`${collection}/:agentId`, { schema: { params: agentParams } }, async (request, reply) => {
    const user = await requireUser(request);
    await store.revokeAgentConnection(user.id, request.params.channelId.toLowerCase(), request.params.agentId.toLowerCase());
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

  const handler = createMcpHandler(({ authInfo }) => {
    const server = new McpServer({ name: "eldstad", version: "0.1.0" });
    // Passed only by the authenticated HTTP adapter below.
    const agent = authInfo?.extra?.agent as AgentPrincipal | undefined;
    if (!agent) return server;
    for (const tool of availableTools(tools, agent)) {
      server.registerTool(tool.name, {
        description: tool.description, inputSchema: tool.schema, annotations: toolAnnotations(tool),
      }, async (input) => {
        try {
          const result = await tool.invoke(agent, input);
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
          if (!(error instanceof RequestError)) {
            app.log.error(error, "Eldstad MCP tool failed");
            return { content: [{ type: "text", text: "Eldstad could not run this tool." }], isError: true };
          }
          const result = { error: toolError(error) };
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: true };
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
        const agent = await authenticate(request);
        const headers = fromNodeHeaders(request.headers);
        headers.delete("content-length");
        headers.delete("authorization");
        headers.delete("cookie");
        const response = await handler.fetch(new Request(mcpUrl, {
          method: request.method,
          headers,
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
        }), { authInfo: { token: "", clientId: agent.id, scopes: [...agent.scopes], extra: { agent } } });
        return reply.send(response);
      } catch (error) {
        return sendAgentError(reply, error);
      }
    },
  });
}
