import type { ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PersonalAgentStore } from "./personal-agent-store.js";
import type { ChatStore } from "./store.js";

export function registerActivityRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  personalAgents: PersonalAgentStore,
): void {
  app.get("/api/chat/activity", async (request) => {
    const { id } = await requireUser(request);
    const [activity, scheduledTasks] = await Promise.all([store.activity(id), personalAgents.taskActivity(id)]);
    return { ...activity, scheduledTasks };
  });
  app.post<{ Params: { runId: string } }>("/api/chat/activity/scheduled-tasks/:runId/read", {
    schema: {
      params: {
        type: "object", required: ["runId"], properties: { runId: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    await personalAgents.markTaskActivityRead((await requireUser(request)).id, request.params.runId.toLowerCase());
    return reply.code(204).send();
  });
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
  app.post<{ Params: { handoffId: string } }>("/api/chat/activity/handoffs/:handoffId/read", {
    schema: {
      params: {
        type: "object", required: ["handoffId"], properties: { handoffId: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    const user = await requireUser(request);
    await store.markHandoffRead(user.id, request.params.handoffId.toLowerCase());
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
