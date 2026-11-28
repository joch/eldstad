import type { ChatUser, SendMessageInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ManagedFederationTransport } from "./managed-federation-transport.js";
import { RequestError, type ChatStore } from "./store.js";

type ChannelParams = { id: string };
type ClaimInput = { token: string; peerId: string; peerName: string; accessToken: string };
type RemotePost = SendMessageInput & { author: { id: string; name: string } };

const uuid = { type: "string", format: "uuid" };
const token = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" };
const name = { type: "string", minLength: 1, maxLength: 80 };
const channelParams = { type: "object", required: ["id"], properties: { id: uuid } };
const claimBody = {
  type: "object", additionalProperties: false, required: ["token", "peerId", "peerName", "accessToken"],
  properties: { token, peerId: uuid, peerName: name, accessToken: token },
};
const postBody = {
  type: "object", additionalProperties: false, required: ["idempotencyKey", "threadId", "body", "author"],
  properties: {
    idempotencyKey: uuid,
    threadId: { anyOf: [uuid, { type: "null" }] },
    body: { type: "string", minLength: 1, maxLength: 8000 },
    author: {
      type: "object", additionalProperties: false, required: ["id", "name"],
      properties: { id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9_-]+$" }, name },
    },
  },
};

function accessToken(request: FastifyRequest): string {
  const credential = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!credential) throw new RequestError(404, "Resource unavailable.");
  return credential;
}

function displayName(input: string): string {
  const value = input.trim();
  if (!value || /\p{Cc}/u.test(value)) throw new RequestError(400, "Enter a valid display name.");
  return value;
}

export function registerFederationHome(
  app: FastifyInstance,
  store: ChatStore,
  origin: string,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  managed?: ManagedFederationTransport,
) {
  app.get<{ Params: ChannelParams }>("/api/chat/channels/:id/share", { schema: { params: channelParams } }, async (request) => {
    const user = await requireUser(request);
    return { share: await store.getChannelShare(user.id, request.params.id.toLowerCase()) };
  });
  app.post<{ Params: ChannelParams }>("/api/chat/channels/:id/share", { schema: { params: channelParams } }, async (request, reply) => {
    const user = await requireUser(request);
    if (managed?.peers.length) throw new RequestError(409, "Propose a share to a configured workspace in Channel settings.");
    const { share, token } = await store.createChannelShare(user.id, request.params.id.toLowerCase());
    return reply.code(201).send({ share, url: `${origin}/share#${token}` });
  });
  app.delete<{ Params: ChannelParams }>("/api/chat/channels/:id/share", { schema: { params: channelParams } }, async (request, reply) => {
    const user = await requireUser(request);
    await store.revokeChannelShare(user.id, request.params.id.toLowerCase());
    return reply.code(204).send();
  });
  app.post<{ Body: ClaimInput }>("/api/federation/redeem", { schema: { body: claimBody } }, async (request) => {
    const { peerId, peerName } = request.body;
    return { ...await store.acceptChannelShare({ ...request.body, peerId: peerId.toLowerCase(), peerName: displayName(peerName) }), origin };
  });
  app.get<{ Params: ChannelParams }>("/api/federation/remote/:id", { schema: { params: channelParams } }, async (request) => ({
    ...await store.readSharedChannel(request.params.id.toLowerCase(), accessToken(request)), origin,
  }));
  app.post<{ Params: ChannelParams; Body: RemotePost }>("/api/federation/remote/:id/messages", {
    schema: { params: channelParams, body: postBody },
  }, async (request) => {
    const credential = accessToken(request);
    const body = request.body.body.trim();
    if (!body || body.includes("\u0000")) throw new RequestError(400, "Enter a valid message.");
    return { message: await store.postSharedMessage(request.params.id.toLowerCase(), credential, {
      body, idempotencyKey: request.body.idempotencyKey.toLowerCase(), threadId: request.body.threadId?.toLowerCase() ?? null,
      author: { ...request.body.author, name: displayName(request.body.author.name) },
    }) };
  });
  if (managed) {
    const path = "/api/federation/v2/remote/:id";
    app.post<{ Params: ChannelParams; Body: { grantId: string } }>(path, {
      schema: { params: channelParams, body: { type: "object", additionalProperties: false, required: ["grantId"],
        properties: { grantId: uuid } } },
    }, async (request) => {
      const peer = managed.authenticate(request);
      return { ...await store.readSharedChannel(request.params.id.toLowerCase(), {
        peerId: peer.id, grantId: request.body.grantId.toLowerCase(),
      }), origin };
    });
    app.post<{ Params: ChannelParams; Body: SendMessageInput & { grantId: string } }>(`${path}/messages`, {
      schema: { params: channelParams, body: { type: "object", additionalProperties: false,
        required: ["grantId", "idempotencyKey", "threadId", "body"], properties: {
          grantId: uuid, idempotencyKey: uuid, threadId: postBody.properties.threadId, body: postBody.properties.body,
        } } },
    }, async (request) => {
      const peer = managed.authenticate(request);
      const body = request.body.body.trim();
      if (!body || body.includes("\u0000")) throw new RequestError(400, "Enter a valid message.");
      const message = await store.postManagedMessage(request.params.id.toLowerCase(), {
        peerId: peer.id, grantId: request.body.grantId.toLowerCase(),
      }, { body, threadId: request.body.threadId?.toLowerCase() ?? null, idempotencyKey: request.body.idempotencyKey.toLowerCase() });
      return { message };
    });
  }
}
