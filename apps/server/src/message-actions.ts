import { reactionEmojis, type ChatUser, type MarkUnreadInput, type SetReactionInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatStore } from "./store.js";

type ChannelParams = { channelId: string };
type MessageParams = ChannelParams & { messageId: string };

const uuid = { type: "string", format: "uuid" };
const reactionSchema = {
  params: {
    type: "object", required: ["channelId", "messageId"],
    properties: { channelId: uuid, messageId: uuid },
  },
  body: {
    type: "object", additionalProperties: false, required: ["emoji", "reacted"],
    properties: { emoji: { type: "string", enum: reactionEmojis }, reacted: { type: "boolean" } },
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
  app.post<{ Params: MessageParams; Body: SetReactionInput }>(
    "/api/chat/channels/:channelId/messages/:messageId/reactions", { schema: reactionSchema }, async (request) => {
      const { id: userId } = await requireUser(request);
      const { channelId, messageId } = request.params;
      return { reactions: await store.setReaction(userId, channelId.toLowerCase(), messageId.toLowerCase(), request.body) };
    },
  );
  app.post<{ Params: ChannelParams; Body: MarkUnreadInput }>(
    "/api/chat/channels/:channelId/unread", { schema: unreadSchema }, async (request) => {
      const { id: userId } = await requireUser(request);
      return store.markUnread(userId, request.params.channelId.toLowerCase(), request.body.messageId.toLowerCase());
    },
  );
}
