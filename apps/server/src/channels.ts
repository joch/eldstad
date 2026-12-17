import { channelKinds, channelPostingPolicies, channelPushModes, forumPostTagLimit, forumPostTitleMaxLength, forumTagNameMaxLength, maxDirectMessageRecipients,
  type ChannelPushPreferences, type ChannelSettingsInput, type ChatUser, type ConversationLinkKind, type CreateChannelInput, type ReorderChannelGroupsInput, type UpdateForumPostInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatReadLimiter } from "./chat-read-limiter.js";
import { RequestError, type ChatStore } from "./store.js";

type ChannelParams = { id: string };
type MemberParams = ChannelParams & { memberId: string };
type LinkParams = { kind: ConversationLinkKind; id: string };
type DirectMessageInput = { userId: string } | { userIds: string[] };
type ForumTagInput = { name: string };
type ForumTagParams = ChannelParams & { tagId: string };
type ForumPostParams = ChannelParams & { postId: string };

const uuid = { type: "string", format: "uuid" };
const userId = { type: "string", minLength: 1, maxLength: 128 };
const channelParams = { type: "object", required: ["id"], properties: { id: uuid } };
const memberParams = {
  type: "object", required: ["id", "memberId"],
  properties: { id: uuid, memberId: { type: "string", minLength: 1, maxLength: 128 } },
};
const linkParams = {
  type: "object", required: ["kind", "id"],
  properties: { id: uuid, kind: { type: "string", enum: ["threads", "messages", "handoffs"] } },
};
const channelDetails = {
  name: { type: "string", minLength: 1, maxLength: 60 },
  description: { type: "string", maxLength: 240 },
};
const createChannelSchema = {
  type: "object", additionalProperties: false, required: ["name", "visibility"],
  properties: {
    ...channelDetails,
    visibility: { type: "string", enum: ["workspace", "private"] },
    kind: { type: "string", enum: channelKinds },
    groupId: uuid,
  },
};
const forumPostQuery = {
  type: "object", additionalProperties: false,
  properties: {
    before: { type: "string", pattern: "^(p:)?[1-9][0-9]{0,15}$" },
    q: { type: "string", maxLength: forumPostTitleMaxLength },
    tagId: uuid,
  },
};
const forumTagBody = {
  type: "object", additionalProperties: false, required: ["name"],
  properties: { name: { type: "string", minLength: 1, maxLength: forumTagNameMaxLength } },
};
const forumTagParams = { type: "object", required: ["id", "tagId"], properties: { id: uuid, tagId: uuid } };
const forumPostParams = { type: "object", required: ["id", "postId"], properties: { id: uuid, postId: uuid } };
export const forumTagIdsSchema = { type: "array", items: uuid, maxItems: forumPostTagLimit, uniqueItems: true };
const updateChannelSchema = {
  type: "object", additionalProperties: false, required: ["name", "description"],
  properties: { ...channelDetails, postingPolicy: { type: "string", enum: channelPostingPolicies } },
};
const groupNameSchema = {
  type: "object", additionalProperties: false, required: ["name"], properties: { name: channelDetails.name },
};
const groupAssignmentSchema = {
  type: "object", additionalProperties: false, required: ["channelKey", "assigned"],
  properties: {
    channelKey: { type: "string", pattern: "^(channel|shared):[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" },
    assigned: { type: "boolean" },
  },
};

function groupName(input: string): string {
  const name = input.trim();
  if (!name || /\p{Cc}/u.test(input)) throw new RequestError(400, "Enter a valid group name.");
  return name;
}

function forumTagName(input: string): string {
  const name = input.trim();
  if (!name || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new RequestError(400, "Enter a single-line tag name.");
  return name;
}

function normalizeChannelDetails(body: { name: string; description?: string }): Pick<ChannelSettingsInput, "name" | "description"> {
  const name = body.name.trim().toLowerCase();
  const description = body.description?.trim() ?? "";
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) {
    throw new RequestError(400, "Use lowercase letters, numbers, and hyphens inside the channel name.");
  }
  if (/\p{Cc}/u.test(description)) throw new RequestError(400, "Enter a valid channel description.");
  return { name, description };
}

export function registerChannelRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  limitChatRead: ChatReadLimiter,
) {
  app.get("/api/chat/channels", (request, reply) =>
    limitChatRead(reply.raw, async () => store.listChannels((await requireUser(request)).id)));
  app.get("/api/chat/channels/state", (request, reply) =>
    limitChatRead(reply.raw, async () => store.listChannelDirectoryState((await requireUser(request)).id)));
  app.get<{ Params: ChannelParams; Querystring: { before?: string; q?: string; tagId?: string } }>("/api/chat/channels/:id/forum-posts", {
    schema: { params: channelParams, querystring: forumPostQuery },
  }, (request, reply) => limitChatRead(reply.raw, async () => {
    const user = await requireUser(request);
    const { before, q, tagId } = request.query;
    const title = q?.trim() || undefined;
    if (title?.includes("\u0000")) throw new RequestError(400, "Enter a valid search term.");
    return store.listForumPosts(user.id, request.params.id.toLowerCase(), { before, title, tagId: tagId?.toLowerCase() });
  }));
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/forum-tags", { schema: { params: channelParams } }, (request, reply) =>
    limitChatRead(reply.raw, async () => ({ tags: await store.listForumTags((await requireUser(request)).id, request.params.id.toLowerCase()) })));
  app.post<{ Params: ChannelParams; Body: ForumTagInput }>("/api/chat/channels/:id/forum-tags", {
    schema: { params: channelParams, body: forumTagBody },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const tag = await store.saveForumTag(user.id, request.params.id.toLowerCase(), forumTagName(request.body.name));
    return reply.code(201).send({ tag });
  });
  app.patch<{ Params: ForumTagParams; Body: ForumTagInput }>("/api/chat/channels/:id/forum-tags/:tagId", {
    schema: { params: forumTagParams, body: forumTagBody },
  }, async (request) => ({
    tag: await store.saveForumTag((await requireUser(request)).id, request.params.id.toLowerCase(),
      forumTagName(request.body.name), request.params.tagId.toLowerCase()),
  }));
  app.delete<{ Params: ForumTagParams }>("/api/chat/channels/:id/forum-tags/:tagId", { schema: { params: forumTagParams } }, async (request, reply) => {
    await store.deleteForumTag((await requireUser(request)).id, request.params.id.toLowerCase(), request.params.tagId.toLowerCase());
    return reply.code(204).send();
  });
  app.patch<{ Params: ForumPostParams; Body: UpdateForumPostInput }>("/api/chat/channels/:id/forum-posts/:postId", {
    schema: { params: forumPostParams, body: {
      type: "object", additionalProperties: false, minProperties: 1,
      properties: {
        tagIds: forumTagIdsSchema, closed: { type: "boolean" }, title: { type: "string", maxLength: forumPostTitleMaxLength },
        expectedTitle: { type: "string", maxLength: forumPostTitleMaxLength },
      },
      dependencies: { title: ["expectedTitle"], expectedTitle: ["title"] },
    } },
  }, async (request) => ({
    message: await store.updateForumPost((await requireUser(request)).id, request.params.id.toLowerCase(), request.params.postId.toLowerCase(), request.body),
  }));
  app.post<{ Body: { name: string } }>("/api/chat/channel-groups", {
    schema: { body: groupNameSchema },
  }, async (request, reply) => {
    const group = await store.createChannelGroup((await requireUser(request)).id, groupName(request.body.name));
    return reply.code(201).send({ group });
  });
  app.put<{ Body: ReorderChannelGroupsInput }>("/api/chat/channel-groups/order", {
    schema: { body: {
      type: "object", additionalProperties: false, required: ["expectedGroupIds", "groupIds"],
      properties: {
        expectedGroupIds: { type: "array", items: uuid, uniqueItems: true, minItems: 2 },
        groupIds: { type: "array", items: uuid, uniqueItems: true, minItems: 2 },
      },
    } },
  }, async (request, reply) => {
    await store.reorderChannelGroups((await requireUser(request)).id, request.body);
    return reply.code(204).send();
  });
  app.patch<{ Params: ChannelParams; Body: { name: string } }>("/api/chat/channel-groups/:id", {
    schema: { params: channelParams, body: groupNameSchema },
  }, async (request) => ({
    group: await store.renameChannelGroup((await requireUser(request)).id, request.params.id.toLowerCase(), groupName(request.body.name)),
  }));
  app.delete<{ Params: ChannelParams }>("/api/chat/channel-groups/:id", { schema: { params: channelParams } }, async (request, reply) => {
    await store.deleteChannelGroup((await requireUser(request)).id, request.params.id.toLowerCase());
    return reply.code(204).send();
  });
  app.put<{ Params: ChannelParams; Body: { channelKey: string; assigned: boolean } }>("/api/chat/channel-groups/:id/channels", {
    schema: { params: channelParams, body: groupAssignmentSchema },
  }, async (request, reply) => {
    const user = await requireUser(request);
    await store.setChannelGroupAssignment(user.id, request.params.id.toLowerCase(), request.body.channelKey.toLowerCase(), request.body.assigned);
    return reply.code(204).send();
  });
  app.get("/api/chat/direct-messages/people", async (request) => store.listDirectMessagePeople((await requireUser(request)).id));
  app.post<{ Body: DirectMessageInput }>("/api/chat/direct-messages", {
    schema: { body: {
      type: "object", additionalProperties: false,
      properties: {
        userId,
        userIds: { type: "array", minItems: 1, maxItems: maxDirectMessageRecipients, uniqueItems: true, items: userId },
      },
      oneOf: [{ required: ["userId"] }, { required: ["userIds"] }],
    } },
  }, async (request) => ({
    channel: await store.openDirectMessage((await requireUser(request)).id,
      "userId" in request.body ? request.body.userId : request.body.userIds),
  }));
  app.put<{ Params: ChannelParams; Body: { closed: boolean } }>("/api/chat/direct-messages/:id/sidebar", {
    schema: { params: channelParams, body: {
      type: "object", additionalProperties: false, required: ["closed"], properties: { closed: { type: "boolean" } },
    } },
  }, async (request, reply) => {
    const user = await requireUser(request);
    await store.setDirectMessageSidebarClosed(user.id, request.params.id.toLowerCase(), request.body.closed);
    return reply.code(204).send();
  });
  app.post<{ Body: CreateChannelInput }>("/api/chat/channels", { schema: { body: createChannelSchema } }, async (request, reply) => {
    const user = await requireUser(request);
    const { visibility, kind, groupId } = request.body;
    const channel = await store.createChannel(user.id, {
      ...normalizeChannelDetails(request.body), visibility, kind, groupId: groupId?.toLowerCase(),
    });
    return reply.code(201).send({ channel });
  });
  app.patch<{ Params: ChannelParams; Body: ChannelSettingsInput }>("/api/chat/channels/:id", {
    schema: { params: channelParams, body: updateChannelSchema },
  }, async (request) => ({
    channel: await store.updateChannel((await requireUser(request)).id, request.params.id.toLowerCase(), {
      ...normalizeChannelDetails(request.body), postingPolicy: request.body.postingPolicy,
    }),
  }));
  app.patch<{ Params: ChannelParams; Body: { archived: boolean } }>("/api/chat/channels/:id/archive", {
    schema: { params: channelParams, body: {
      type: "object", additionalProperties: false, required: ["archived"], properties: { archived: { type: "boolean" } },
    } },
  }, async (request) => ({
    channel: await store.setChannelArchived((await requireUser(request)).id, request.params.id.toLowerCase(), request.body.archived),
  }));
  app.delete<{ Params: ChannelParams; Body: { name: string } }>("/api/chat/channels/:id", {
    schema: { params: channelParams, body: {
      type: "object", additionalProperties: false, required: ["name"], properties: { name: channelDetails.name },
    } },
  }, async (request, reply) => {
    const user = await requireUser(request);
    await store.deleteChannel(user.id, request.params.id.toLowerCase(), request.body.name);
    return reply.code(204).send();
  });
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/members", { schema: { params: channelParams } }, async (request) => {
    const user = await requireUser(request);
    return store.getChannelMembers(user.id, request.params.id.toLowerCase());
  });
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/people", { schema: { params: channelParams } }, async (request) =>
    store.getChannelPeople((await requireUser(request)).id, request.params.id.toLowerCase()));
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/notifications", { schema: { params: channelParams } },
    async (request): Promise<ChannelPushPreferences> => ({
      mode: await store.getChannelPushMode((await requireUser(request)).id, request.params.id.toLowerCase()),
    }));
  app.patch<{ Params: ChannelParams; Body: ChannelPushPreferences }>("/api/chat/channels/:id/notifications", {
    schema: { params: channelParams, body: {
      type: "object", additionalProperties: false, required: ["mode"], properties: { mode: { type: "string", enum: channelPushModes } },
    } },
  }, async (request): Promise<ChannelPushPreferences> => {
    const user = await requireUser(request);
    await store.setChannelPushMode(user.id, request.params.id.toLowerCase(), request.body.mode);
    return { mode: request.body.mode };
  });
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/ownership", { schema: { params: channelParams } }, async (request) => ({
    members: await store.channelOwnershipCandidates((await requireUser(request)).id, request.params.id.toLowerCase()),
  }));
  app.put<{ Params: ChannelParams; Body: { memberId: string } }>("/api/chat/channels/:id/ownership", {
    schema: { params: channelParams, body: {
      type: "object", additionalProperties: false, required: ["memberId"], properties: { memberId: userId },
    } },
  }, async (request) => ({
    channel: await store.transferChannelOwnership((await requireUser(request)).id, request.params.id.toLowerCase(), request.body.memberId),
  }));
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/references", { schema: { params: channelParams } }, async (request) => {
    const user = await requireUser(request);
    return store.messageReferenceChoices(user.id, request.params.id.toLowerCase());
  });
  app.route<{ Params: MemberParams }>({
    method: ["PUT", "DELETE"], url: "/api/chat/channels/:id/members/:memberId", schema: { params: memberParams },
    handler: async (request, reply) => {
      const user = await requireUser(request);
      await store.setPrivateChannelMember(user.id, request.params.id.toLowerCase(), request.params.memberId, request.method === "PUT");
      return reply.code(204).send();
    },
  });
  app.get<{ Params: LinkParams }>("/api/chat/resolve/:kind/:id", { schema: { params: linkParams } }, async (request) => {
    const user = await requireUser(request);
    return { channelId: await store.findChannelForLink(user.id, request.params.kind, request.params.id.toLowerCase()) };
  });
}
