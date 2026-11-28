import { toUSVString } from "node:util";
import type { ChatUser, EditMessageInput, MarkUnreadInput, SetMessagePinInput, SetReactionInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { messageReferenceSchema } from "./message-reference-schema.js";
import { normalizeReactionEmoji } from "./reaction-emoji.js";
import { RequestError, type ChatStore } from "./store.js";

type ChannelParams = { channelId: string };
type MessageParams = ChannelParams & { messageId: string };

const uuid = { type: "string", format: "uuid" };
const messageParams = {
  type: "object", required: ["channelId", "messageId"],
  properties: { channelId: uuid, messageId: uuid },
};
const editSchema = {
  params: messageParams,
  body: {
    type: "object", additionalProperties: false, required: ["body", "expectedVersion"],
    properties: {
      body: { type: "string", maxLength: 8000 },
      expectedVersion: { type: "integer", minimum: 0, maximum: 2_147_483_647 },
      references: messageReferenceSchema,
    },
  },
};
const reactionSchema = {
  params: messageParams,
  body: {
    type: "object", additionalProperties: false, required: ["reacted"],
    properties: { emoji: { type: "string", minLength: 1, maxLength: 32 }, customEmojiId: uuid, reacted: { type: "boolean" } },
    oneOf: [{ required: ["emoji"] }, { required: ["customEmojiId"] }],
  },
};
const pinSchema = {
  params: messageParams,
  body: {
    type: "object", additionalProperties: false, required: ["pinned"],
    properties: { pinned: { type: "boolean" } },
  },
};
const savedSchema = {
  params: messageParams,
  body: {
    type: "object", additionalProperties: false, required: ["saved"],
    properties: { saved: { type: "boolean" } },
  },
};
const unreadSchema = {
  params: { type: "object", required: ["channelId"], properties: { channelId: uuid } },
  body: {
    type: "object", additionalProperties: false, required: ["messageId"], properties: { messageId: uuid },
  },
};

export function registerMessageActions(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  app.get("/api/chat/saved-messages", async (request) => {
    const { id: userId } = await requireUser(request);
    return { messages: await store.listSavedMessages(userId) };
  });
  app.put<{ Params: MessageParams; Body: { saved: boolean } }>(
    "/api/chat/channels/:channelId/messages/:messageId/saved", { schema: savedSchema }, async (request) => {
      const { id: userId } = await requireUser(request);
      const { channelId, messageId } = request.params;
      return { message: await store.setMessageSaved(userId, channelId.toLowerCase(), messageId.toLowerCase(), request.body.saved) };
    },
  );
  app.patch<{ Params: MessageParams; Body: EditMessageInput }>(
    "/api/chat/channels/:channelId/messages/:messageId", { schema: editSchema }, async (request) => {
      const user = await requireUser(request);
      const { channelId, messageId } = request.params;
      const body = toUSVString(request.body.body.trim());
      if (body.includes("\u0000")) throw new RequestError(400, "Enter a valid message.");
      const message = await store.editMessage(user, channelId.toLowerCase(), messageId.toLowerCase(), {
        body, expectedVersion: request.body.expectedVersion, references: request.body.references,
      });
      return { message };
    },
  );
  app.delete<{ Params: MessageParams }>(
    "/api/chat/channels/:channelId/messages/:messageId", { schema: { params: messageParams } }, async (request, reply) => {
      const { id: userId } = await requireUser(request);
      const { channelId, messageId } = request.params;
      await store.deleteMessage(userId, channelId.toLowerCase(), messageId.toLowerCase());
      return reply.code(204).send();
    },
  );
  app.get<{ Params: MessageParams }>(
    "/api/chat/channels/:channelId/messages/:messageId/reactions", { schema: { params: messageParams } }, async (request) => {
      const { id: userId } = await requireUser(request);
      const { channelId, messageId } = request.params;
      return { reactions: await store.listReactionPeople(userId, channelId.toLowerCase(), messageId.toLowerCase()) };
    },
  );
  app.post<{ Params: MessageParams; Body: SetReactionInput }>(
    "/api/chat/channels/:channelId/messages/:messageId/reactions", { schema: reactionSchema }, async (request) => {
      const { id: userId } = await requireUser(request);
      const { channelId, messageId } = request.params;
      const body = request.body;
      let input: SetReactionInput;
      if (body.customEmojiId !== undefined) {
        input = { customEmojiId: body.customEmojiId.toLowerCase(), reacted: body.reacted };
      } else {
        const emoji = normalizeReactionEmoji(body.emoji);
        if (!emoji) throw new RequestError(400, "Choose a single Unicode emoji.");
        input = { emoji, reacted: body.reacted };
      }
      return { reactions: await store.setReaction(userId, channelId.toLowerCase(), messageId.toLowerCase(), input) };
    },
  );
  app.put<{ Params: MessageParams; Body: SetMessagePinInput }>(
    "/api/chat/channels/:channelId/messages/:messageId/pin", { schema: pinSchema }, async (request, reply) => {
      const { id: userId } = await requireUser(request);
      const { channelId, messageId } = request.params;
      await store.setMessagePin(userId, channelId.toLowerCase(), messageId.toLowerCase(), request.body.pinned);
      return reply.code(204).send();
    },
  );
  app.post<{ Params: ChannelParams; Body: MarkUnreadInput }>(
    "/api/chat/channels/:channelId/unread", { schema: unreadSchema }, async (request) => {
      const { id: userId } = await requireUser(request);
      return store.markUnread(userId, request.params.channelId.toLowerCase(), request.body.messageId.toLowerCase());
    },
  );
}
