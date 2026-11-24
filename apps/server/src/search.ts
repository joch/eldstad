import type { ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { RequestError, type ChatStore } from "./store.js";

type SearchQuery = { q: string; channelId?: string };

const searchSchema = {
  querystring: {
    type: "object", additionalProperties: false, required: ["q"],
    properties: { q: { type: "string" }, channelId: { type: "string", format: "uuid" } },
  },
};

export function registerSearchRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
): void {
  app.get<{ Querystring: SearchQuery }>("/api/chat/search", { schema: searchSchema }, async (request) => {
    const user = await requireUser(request);
    const q = request.query.q.trim();
    if (q.length < 2 || q.length > 200 || q.includes("\u0000")) {
      throw new RequestError(400, "Enter a search query between 2 and 200 characters.");
    }
    return store.searchMessages(user.id, q, request.query.channelId?.toLowerCase());
  });
}
