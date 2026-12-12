import { nativePushReadReferenceLimit, type ChatNativePushConfig, type ChatNativePushReadState,
  type ChatNativePushSubscription } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { validNativePushPreviewKey } from "./native-push-preview.js";
import { RequestError, type ChatStore } from "./store.js";
import type { WorkspacePushRelay } from "./workspace-push-relay.js";

type BrowserSession = { id: string; userId: string };

const installationId = { type: "string", format: "uuid" };
const accountId = { type: "string", minLength: 1, maxLength: 128 };
const previewKeySchema = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", maxLength: 43 };
const body = (properties: object, required: string[]) => ({
  type: "object", additionalProperties: false, properties, required,
});

export function registerNativePushRoutes(app: FastifyInstance, store: ChatStore, available: boolean,
  requireSession: (request: FastifyRequest) => Promise<BrowserSession>, relay?: WorkspacePushRelay) {
  app.get<{ Querystring: { relay?: string } }>("/api/push/native", async (request, reply) => {
    const session = await requireSession(request);
    const usesRelay = request.query.relay === "1" && await relay?.available(session.userId);
    return reply.header("Cache-Control", "no-store")
      .send({ available: usesRelay || available, accountId: session.userId, previews: true,
        ...(usesRelay && { transport: "relay" as const }) } satisfies ChatNativePushConfig);
  });

  app.get<{ Querystring: { reference: string | string[] } }>("/api/push/native/read-state", {
    schema: { querystring: body({ reference: { anyOf: [installationId, {
      type: "array", items: installationId, minItems: 1, maxItems: nativePushReadReferenceLimit,
    }] } }, ["reference"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    const references = [request.query.reference].flat().map((reference) => reference.toLowerCase());
    const readReferences = await store.readNativePushReferences(session.userId, [...new Set(references)]);
    return reply.header("Cache-Control", "no-store").send({ readReferences } satisfies ChatNativePushReadState);
  });

  app.put<{ Body: ChatNativePushSubscription & { accountId: string } }>("/api/push/native/subscription", {
    schema: { body: body({
      installationId,
      token: { type: "string", pattern: "^(?:[A-Fa-f0-9]{2}){16,128}$", maxLength: 256 },
      accountId,
      previewKey: previewKeySchema,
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
    }, relay?.bindingOrigins);
    return reply.code(204).send();
  });

  app.delete<{ Body: Pick<ChatNativePushSubscription, "installationId"> }>("/api/push/native/subscription", {
    schema: { body: body({ installationId }, ["installationId"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    await store.unsubscribeNativePush(session.userId, request.body.installationId.toLowerCase());
    return reply.code(204).send();
  });

  if (!relay) return;

  const ownerPath = "/api/workspace/native-push-relay";
  app.get(ownerPath, async (request, reply) => {
    const session = await requireSession(request);
    try {
      return reply.header("Cache-Control", "no-store").send({ status: await relay.ownerStatus(session.userId) });
    } catch (error) {
      if (!(error instanceof RequestError) || error.statusCode !== 503) throw error;
      return reply.code(503).header("Cache-Control", "no-store").send({
        message: error.message, code: "NATIVE_PUSH_RELAY_UNREACHABLE",
      });
    }
  });
  app.post(ownerPath, { bodyLimit: 1024 }, async (request, reply) => {
    const session = await requireSession(request);
    return reply.header("Cache-Control", "no-store").send({ status: await relay.enroll(session.userId) });
  });
  app.post(`${ownerPath}/claim`, { bodyLimit: 1024 }, async (request, reply) => {
    const session = await requireSession(request);
    return reply.header("Cache-Control", "no-store").send(await relay.dashboardClaim(session.userId));
  });
  app.delete(ownerPath, async (request, reply) => {
    const session = await requireSession(request);
    await relay.disconnect(session.userId);
    return reply.code(204).send();
  });

  type PairInput = { accountId: string; installationId: string };
  type ActivateInput = PairInput & { workspaceId: string; ticket: string; registrationId: string; previewKey?: string };
  const relayPath = "/api/push/native/relay";
  app.post<{ Body: PairInput }>(`${relayPath}/pair`, {
    bodyLimit: 1024,
    schema: { body: body({ accountId, installationId }, ["accountId", "installationId"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    if (session.userId !== request.body.accountId) throw new RequestError(409, "The signed-in workspace account changed.");
    return reply.header("Cache-Control", "no-store").send(await relay.pair(session, request.body.installationId.toLowerCase()));
  });
  app.post<{ Body: ActivateInput }>(`${relayPath}/activate`, {
    bodyLimit: 2048,
    schema: { body: body({ accountId, installationId, workspaceId: installationId, registrationId: installationId,
      ticket: previewKeySchema, previewKey: previewKeySchema }, ["accountId", "installationId", "workspaceId", "ticket", "registrationId"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    const { workspaceId, installationId, ticket, registrationId, previewKey } = request.body;
    if (session.userId !== request.body.accountId) throw new RequestError(409, "The signed-in workspace account changed.");
    if (previewKey !== undefined && !validNativePushPreviewKey(previewKey)) {
      throw new RequestError(400, "The native notification preview key is invalid.");
    }
    await relay.activate(session, { installationId: installationId.toLowerCase(), workspaceId: workspaceId.toLowerCase(),
      registrationId: registrationId.toLowerCase(), ticket, previewKey });
    return reply.code(204).send();
  });
  app.get<{ Params: { reference: string } }>(`${relayPath}/destination/:reference`, {
    schema: { params: body({ reference: installationId }, ["reference"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    reply.header("Cache-Control", "no-store");
    const destination = await relay.destination(session.userId, request.params.reference.toLowerCase());
    if (!destination || await store.findChannelForLink(session.userId, "messages", destination.message_id) !== destination.channel_id) {
      throw new RequestError(404, "This notification is no longer available.");
    }
    return { path: `/messages/${destination.message_id}` };
  });
}
