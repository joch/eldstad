import type { ChatNativePushConfig, ChatNativePushSubscription } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { validNativePushPreviewKey } from "./native-push-preview.js";
import { RequestError, type ChatStore } from "./store.js";

type BrowserSession = { id: string; userId: string };

const installationId = { type: "string", format: "uuid" };
const body = (properties: object, required: string[]) => ({
  type: "object", additionalProperties: false, properties, required,
});

export function registerNativePushRoutes(app: FastifyInstance, store: ChatStore, available: boolean,
  requireSession: (request: FastifyRequest) => Promise<BrowserSession>) {
  app.get("/api/push/native", async (request, reply) => {
    const session = await requireSession(request);
    return reply.header("Cache-Control", "no-store")
      .send({ available, accountId: session.userId, previews: true } satisfies ChatNativePushConfig);
  });

  app.put<{ Body: ChatNativePushSubscription & { accountId: string } }>("/api/push/native/subscription", {
    schema: { body: body({
      installationId,
      token: { type: "string", pattern: "^(?:[A-Fa-f0-9]{2}){16,128}$", maxLength: 256 },
      accountId: { type: "string", minLength: 1, maxLength: 128 },
      previewKey: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", maxLength: 43 },
    }, ["installationId", "token", "accountId"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    if (!available) throw new RequestError(503, "Native push is unavailable on this workspace.");
    if (session.userId !== request.body.accountId) throw new RequestError(409, "The signed-in workspace account changed.");
    const { previewKey } = request.body;
    if (previewKey !== undefined && !validNativePushPreviewKey(previewKey)) {
      throw new RequestError(400, "The native notification preview key is invalid.");
    }
    await store.subscribeNativePush(session.userId, session.id, {
      installationId: request.body.installationId.toLowerCase(), token: request.body.token.toLowerCase(),
      previewKey,
    });
    return reply.code(204).send();
  });

  app.delete<{ Body: Pick<ChatNativePushSubscription, "installationId"> }>("/api/push/native/subscription", {
    schema: { body: body({ installationId }, ["installationId"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    await store.unsubscribeNativePush(session.userId, request.body.installationId.toLowerCase());
    return reply.code(204).send();
  });
}
