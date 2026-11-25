import type { ChatUser, SendMessageInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AttachmentStorage } from "./attachment-storage.js";
import { streamPublishedAttachment } from "./attachments.js";
import { RequestError, type ChatStore } from "./store.js";

type GuestMessage = Pick<SendMessageInput, "idempotencyKey" | "threadId" | "body">;
type GuestFile = { Params: { id: string } };
const path = "/api/guest";
const uuid = { type: "string", format: "uuid" };
const schemaObject = (properties: Record<string, unknown>) => ({
  type: "object", required: Object.keys(properties), additionalProperties: false, properties,
});

export function registerGuestChatRoutes(app: FastifyInstance, store: ChatStore, storage: AttachmentStorage,
  requireGuest: (request: FastifyRequest) => Promise<ChatUser>): void {
  app.get(path + "/chat", async (request) => store.guestSnapshot((await requireGuest(request)).id));

  app.post<{ Body: GuestMessage }>(path + "/messages", {
    schema: { body: schemaObject({ idempotencyKey: uuid, threadId: { anyOf: [uuid, { type: "null" }] },
      body: { type: "string", maxLength: 8000 },
    }) },
  }, async (request, reply) => {
    const user = await requireGuest(request);
    const body = request.body.body.trim();
    if (!body || body.includes("\u0000")) throw new RequestError(400, "Enter a message.");
    const message = await store.postGuestMessage(user, { body, idempotencyKey: request.body.idempotencyKey.toLowerCase(),
      threadId: request.body.threadId?.toLowerCase() ?? null });
    return reply.code(201).send(message);
  });

  app.post<{ Body: { through: number } }>(path + "/read", {
    schema: { body: schemaObject({ through: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }) },
  }, async (request, reply) => {
    await store.markGuestRead((await requireGuest(request)).id, request.body.through);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { q: string } }>(path + "/search", {
    schema: { querystring: schemaObject({ q: { type: "string" } }) },
  }, async (request) => {
    const user = await requireGuest(request);
    const term = request.query.q.trim();
    if (term.length < 2 || term.length > 200 || term.includes("\u0000")) {
      throw new RequestError(400, "Enter a search query between 2 and 200 characters.");
    }
    return store.searchGuestMessages(user.id, term);
  });

  async function send(request: FastifyRequest<GuestFile>, reply: FastifyReply, preview: boolean) {
    const { id } = await requireGuest(request);
    const file = await store.guestAttachment(id, request.params.id.toLowerCase());
    return streamPublishedAttachment(request, reply, storage, file, preview);
  }
  const fileSchema = { schema: { params: schemaObject({ id: uuid }) } };
  app.get<GuestFile>(path + "/files/:id", fileSchema, (request, reply) => send(request, reply, false));
  app.get<GuestFile>(path + "/files/:id/preview", fileSchema, (request, reply) => send(request, reply, true));
}
