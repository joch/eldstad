import { workspaceEmojiNamePattern, type ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { maxRasterImageBytes, rasterImageContentType, rawImageContentType, sendRasterImage } from "./raster-image.js";
import { RequestError, type ChatStore } from "./store.js";

const path = "/api/workspace/emoji";
const maxConcurrentUploads = 8;
const emojiParams = {
  type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } },
};

export function registerWorkspaceEmojiRoutes(app: FastifyInstance, store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>) {
  app.get(path, async (request) => ({ emoji: await store.listWorkspaceEmoji((await requireUser(request)).id) }));

  app.register(async (uploads) => {
    const authors = new WeakMap<FastifyRequest, string>();
    let inFlight = 0;
    uploads.addContentTypeParser(rawImageContentType, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    uploads.post<{ Body: Buffer; Querystring: { name: string } }>(path, {
      bodyLimit: maxRasterImageBytes,
      schema: { querystring: {
        type: "object", additionalProperties: false, required: ["name"],
        properties: { name: { type: "string", minLength: 1, maxLength: 64 } },
      } },
      onRequest: async (request, reply) => {
        const { id } = await requireUser(request);
        await store.checkWorkspaceEmojiUpload(id);
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== rawImageContentType) {
          throw new RequestError(415, "Use application/octet-stream for emoji upload.");
        }
        if (inFlight >= maxConcurrentUploads) throw new RequestError(503, "Emoji uploads are busy. Try again shortly.");
        if (reply.raw.destroyed) return;
        inFlight++;
        reply.raw.once("close", () => { inFlight--; });
        authors.set(request, id);
      },
    }, async (request, reply) => {
      const id = authors.get(request);
      if (!id) throw new RequestError(401, "Sign in to continue.");
      const name = request.query.name.trim().toLowerCase();
      if (!workspaceEmojiNamePattern.test(name)) {
        throw new RequestError(400, "Use 2–32 letters, numbers, underscores, or hyphens, starting with a letter or number.");
      }
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new RequestError(400, "Choose an image to upload.");
      const emoji = await store.addWorkspaceEmoji(id, name, { bytes, contentType: rasterImageContentType(bytes) });
      return reply.code(201).send({ emoji });
    });
  });

  app.get<{ Params: { id: string } }>(`${path}/:id`, { schema: { params: emojiParams } }, async (request, reply) =>
    sendRasterImage(reply, await store.workspaceEmojiImage((await requireUser(request)).id, request.params.id.toLowerCase())));

  app.delete<{ Params: { id: string } }>(`${path}/:id`, { schema: { params: emojiParams } }, async (request, reply) => {
    await store.retireWorkspaceEmoji((await requireUser(request)).id, request.params.id.toLowerCase());
    return reply.code(204).send();
  });
}
