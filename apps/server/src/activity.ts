import type { ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatStore } from "./store.js";

export function registerActivityRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
): void {
  app.get("/api/chat/activity", async (request) => store.activity((await requireUser(request)).id));
  app.post<{ Params: { messageId: string } }>("/api/chat/activity/mentions/:messageId/read", {
    schema: {
      params: {
        type: "object", required: ["messageId"], properties: { messageId: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    const user = await requireUser(request);
    await store.markMentionRead(user.id, request.params.messageId.toLowerCase());
    return reply.code(204).send();
  });
  app.post<{ Params: { threadId: string }; Body: { following: boolean } }>("/api/chat/threads/:threadId/follow", {
    schema: {
      params: {
        type: "object", required: ["threadId"],
        properties: { threadId: { type: "string", format: "uuid" } },
      },
      body: {
        type: "object", additionalProperties: false, required: ["following"],
        properties: { following: { type: "boolean" } },
      },
    },
  }, async (request) => {
    const user = await requireUser(request);
    const { following } = request.body;
    await store.setThreadFollow(user.id, request.params.threadId.toLowerCase(), following);
    return { following };
  });
}
