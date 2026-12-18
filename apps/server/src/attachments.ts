import { attachmentVideoType } from "./attachment-video.js";
import { createHash } from "node:crypto";
import { attachmentMaxBytes, type ChatAttachment, type ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AttachmentRange, AttachmentStorage } from "./attachment-storage.js";
import { RequestError, type ChatStore } from "./store.js";

const attachmentPath = "/api/chat/channels/:channelId/attachments/:attachmentId";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const paramsSchema = {
  params: {
    type: "object", required: ["channelId", "attachmentId"],
    properties: { channelId: { type: "string", format: "uuid" }, attachmentId: { type: "string", format: "uuid" } },
  },
};
const rawType = "application/octet-stream";
const maxConcurrentUploads = 8;
const sweepEveryMs = 60_000;
const maxSweptPerRun = 20;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const jpegSignature = Buffer.from("ffd8ff", "hex");
type AttachmentParams = { channelId: string; attachmentId: string };
type AttachmentRoute = { Params: AttachmentParams };

function fileName(value: string | string[] | undefined) {
  try {
    const name = typeof value === "string" ? decodeURIComponent(value).trim() : "";
    if (name && name !== "." && name !== ".." && Array.from(name).length <= 255
      && !/[\p{Cc}\u202A-\u202E\u2066-\u2069/\\]/u.test(name)) return name;
  } catch {
    // Invalid percent encoding is handled like other invalid names.
  }
  throw new RequestError(400, "Use a valid file name.");
}

function contentType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(pngSignature)) return "image/png";
  if (bytes.subarray(0, 3).equals(jpegSignature)) return "image/jpeg";
  const prefix = bytes.toString("latin1", 0, 16);
  if (prefix.startsWith("GIF87a") || prefix.startsWith("GIF89a")) return "image/gif";
  if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WEBP") return "image/webp";
  if (prefix.startsWith("%PDF-")) return "application/pdf";
  return attachmentVideoType(bytes) ?? rawType;
}

function disposition(inline: boolean, name: string) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase());
  return (inline ? "inline" : "attachment") + '; filename="' + fallback + '"; filename*=UTF-8\'\'' + encoded;
}

// Ignore malformed and multipart ranges. A valid but unsatisfiable range returns 416.
function videoRange(header: string, size: number): AttachmentRange | undefined | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Number(match[2]) : size - 1;
  if (start >= size) return null;
  if (end < start) return undefined;
  return { start, end: Math.min(end, size - 1) };
}

export async function streamPublishedAttachment(request: FastifyRequest, reply: FastifyReply, storage: AttachmentStorage,
  { attachment, key }: { attachment: ChatAttachment; key: string }, preview: boolean) {
  if (preview && !attachment.preview) throw new RequestError(404, "Resource unavailable.");
  let range: AttachmentRange | undefined;
  if (preview && attachment.contentType.startsWith("video/")) {
    reply.header("Accept-Ranges", "bytes");
    // No validators are issued for previews, so If-Range always needs the full response.
    if (request.method === "GET" && request.headers.range && !request.headers["if-range"]) {
      const requested = videoRange(request.headers.range, attachment.size);
      if (requested === null) return reply.code(416).header("Content-Range", `bytes */${attachment.size}`).send();
      range = requested;
    }
  }
  let file;
  try {
    file = await storage.open(key, range);
  } catch {
    request.log.warn("Could not open a published attachment.");
    throw new RequestError(503, "Could not open the attachment. Try again.");
  }
  if (range) reply.code(206).header("Content-Range", `bytes ${range.start}-${range.end}/${attachment.size}`);
  return reply.type(preview ? attachment.contentType : rawType)
    .header("Content-Length", range ? range.end - range.start + 1 : attachment.size)
    .header("Content-Disposition", disposition(preview, attachment.name))
    .header("X-Content-Type-Options", "nosniff")
    .header("Cross-Origin-Resource-Policy", "same-origin")
    .header("Content-Security-Policy", "default-src 'none'; sandbox")
    .send(file);
}

export function registerAttachmentRoutes(
  app: FastifyInstance,
  store: ChatStore,
  storage: AttachmentStorage,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let cleanup: Promise<void> | undefined;
  let stopping = false;

  function sweep() {
    if (stopping || cleanup) return;
    cleanup = (async () => {
      for (let count = 0; count < maxSweptPerRun && !stopping; count++) {
        const result = await store.pruneAttachment((key) => storage.delete(key));
        if (result === "none") break;
        if (result === "deferred") app.log.warn("Could not remove an attachment object. Cleanup will retry.");
      }
    })().catch(() => {
      app.log.warn("Could not finish attachment cleanup. Cleanup will retry.");
    }).finally(() => {
      cleanup = undefined;
    });
  }

  app.addHook("preClose", async () => {
    stopping = true;
    if (timer) clearInterval(timer);
    await cleanup;
  });
  app.addHook("onClose", async () => { await storage.close?.(); });

  app.register(async (uploads) => {
    const authors = new WeakMap<FastifyRequest, string>();
    let inFlight = 0;
    uploads.addContentTypeParser(rawType, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    uploads.put<AttachmentRoute & { Body: Buffer }>(attachmentPath, {
      schema: paramsSchema,
      bodyLimit: attachmentMaxBytes,
      onRequest: async (request, reply) => {
        const { channelId, attachmentId } = request.params;
        if (!uuid.test(channelId) || !uuid.test(attachmentId)) throw new RequestError(400, "Use a valid attachment link.");
        const { id } = await requireUser(request);
        await store.checkAttachmentUpload(id, channelId.toLowerCase());
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== rawType) {
          throw new RequestError(415, "Use application/octet-stream for file upload.");
        }
        if (inFlight >= maxConcurrentUploads) throw new RequestError(503, "File uploads are busy. Try again shortly.");
        if (reply.raw.destroyed) return;
        inFlight++;
        reply.raw.once("close", () => { inFlight--; });
        authors.set(request, id);
      },
    }, async (request) => {
      const userId = authors.get(request);
      if (!userId) throw new RequestError(401, "Sign in to continue.");
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new RequestError(400, "Choose a nonempty file.");
      const attachment = await store.uploadAttachment(userId, request.params.channelId.toLowerCase(), {
        id: request.params.attachmentId.toLowerCase(),
        file_name: fileName(request.headers["x-eldstad-filename"]),
        size: bytes.length,
        content_type: contentType(bytes),
        digest: createHash("sha256").update(bytes).digest("hex"),
      }, async (key) => {
        try {
          await storage.put(key, bytes);
        } catch {
          request.log.warn("Could not store an attachment.");
          throw new RequestError(503, "Could not save the attachment. Try again.");
        }
      });
      return { attachment };
    });
  });

  app.delete<AttachmentRoute>(attachmentPath, { schema: paramsSchema }, async (request, reply) => {
    const { id } = await requireUser(request);
    await store.discardAttachment(id, request.params.channelId.toLowerCase(), request.params.attachmentId.toLowerCase());
    sweep();
    return reply.code(204).send();
  });

  async function sendAttachment(request: FastifyRequest<AttachmentRoute>, reply: FastifyReply, preview: boolean) {
    const { id } = await requireUser(request);
    const file = await store.publishedAttachment(id,
      request.params.channelId.toLowerCase(), request.params.attachmentId.toLowerCase());
    return streamPublishedAttachment(request, reply, storage, file, preview);
  }

  app.get<AttachmentRoute>(attachmentPath, { schema: paramsSchema }, (request, reply) => sendAttachment(request, reply, false));
  app.get<AttachmentRoute>(attachmentPath + "/preview", { schema: paramsSchema }, (request, reply) => sendAttachment(request, reply, true));

  return () => {
    sweep();
    timer = setInterval(sweep, sweepEveryMs);
    timer.unref();
  };
}
