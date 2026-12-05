import { firstPreviewLink, publicMediaPreviewLink, type ChatUser, type MessageLinkPreviewData } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { fetchLinkImage, fetchLinkMetadata, parsePreviewUrl } from "./link-preview-fetch.js";
import { RequestError, type ChatStore } from "./store.js";

const maxInFlight = 6;
const successTtl = 30 * 60_000;
const emptyTtl = 5 * 60_000;

type PreviewCache<T> = {
  entries: Map<string, { value: T | null; expires: number }>;
  pending: Map<string, Promise<T | null>>;
  capacity: number;
};

function previewCache<T>(capacity: number): PreviewCache<T> {
  return { entries: new Map(), pending: new Map(), capacity };
}

type Params = { channelId: string; messageId: string; editVersion: string };
const uuid = { type: "string", format: "uuid" };
const schema = {
  params: {
    type: "object", required: ["channelId", "messageId", "editVersion"],
    properties: { channelId: uuid, messageId: uuid, editVersion: { type: "string", pattern: "^(0|[1-9][0-9]{0,9})$" } },
  },
};
const path = "/api/chat/channels/:channelId/messages/:messageId/link-preview/:editVersion";

export function registerLinkPreviews(
  app: FastifyInstance,
  store: Pick<ChatStore, "messagePreviewBody" | "removeMessageLinkPreview">,
  origin: string,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  const metadata = previewCache<NonNullable<Awaited<ReturnType<typeof fetchLinkMetadata>>>>(256);
  const images = previewCache<NonNullable<Awaited<ReturnType<typeof fetchLinkImage>>>>(32);
  const shutdown = new AbortController();
  const instanceHost = new URL(origin).hostname.replace(/\.$/, "");
  let inFlight = 0;
  app.addHook("preClose", async () => shutdown.abort());

  function load<T>(cache: PreviewCache<T>, url: URL, fetch: (url: URL, signal: AbortSignal) => Promise<T | null>) {
    const key = url.href;
    const entry = cache.entries.get(key);
    if (entry) {
      cache.entries.delete(key);
      if (entry.expires > Date.now()) {
        cache.entries.set(key, entry);
        return Promise.resolve(entry.value);
      }
    }
    const pending = cache.pending.get(key);
    if (pending) return pending;
    if (inFlight >= maxInFlight || shutdown.signal.aborted) return Promise.resolve(null);
    inFlight++;
    const promise = fetch(url, shutdown.signal).then((value) => {
      cache.entries.set(key, { value, expires: Date.now() + (value ? successTtl : emptyTtl) });
      if (cache.entries.size > cache.capacity) cache.entries.delete(cache.entries.keys().next().value!);
      return value;
    }).finally(() => {
      cache.pending.delete(key);
      inFlight--;
    });
    cache.pending.set(key, promise);
    return promise;
  }

  async function messageTarget(request: FastifyRequest<{ Params: Params }>) {
    const { id: userId } = await requireUser(request);
    const { channelId, messageId, editVersion } = request.params;
    const version = Number(editVersion);
    if (version > 2_147_483_647) throw new RequestError(400, "Invalid message revision.");
    return [userId, channelId.toLowerCase(), messageId.toLowerCase(), version] as const;
  }

  function targetUrl(link: string) {
    const original = new URL(link);
    if (original.hostname.replace(/\.$/, "") === instanceHost) return;
    const target = publicMediaPreviewLink(original)?.url ?? parsePreviewUrl(link);
    if (target?.hostname !== instanceHost) return target;
  }

  function previewLink(body: string) {
    return firstPreviewLink(body, (link) => !!targetUrl(link));
  }

  async function messagePreview(target: Awaited<ReturnType<typeof messageTarget>>) {
    const body = await store.messagePreviewBody(...target);
    const href = body && previewLink(body);
    if (!href) return null;
    const url = targetUrl(href);
    if (!url) return null;
    const page = await load(metadata, url, fetchLinkMetadata);
    // The preview may have been removed while the shared fetch was pending.
    if (page && await store.messagePreviewBody(...target) === null) return null;
    return page ? { page, href } : null;
  }

  app.delete<{ Params: Params }>(path, { schema }, async (request, reply) => {
    const target = await messageTarget(request);
    await store.removeMessageLinkPreview(...target, (body) => !!previewLink(body));
    return reply.code(204).send();
  });

  app.get<{ Params: Params }>(path, { schema }, async (request, reply): Promise<{ preview: MessageLinkPreviewData | null }> => {
    reply.header("Cache-Control", "private, no-store");
    const preview = await messagePreview(await messageTarget(request));
    if (!preview) return { preview: null };
    const { title, description, siteName, imageUrl, kind } = preview.page;
    return { preview: { url: preview.href, title, description, siteName, hasImage: !!imageUrl, kind } };
  });

  app.get<{ Params: Params }>(path + "/image", { schema }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const target = await messageTarget(request);
    const preview = await messagePreview(target);
    const url = preview?.page.imageUrl && parsePreviewUrl(preview.page.imageUrl);
    const image = url && await load(images, url, fetchLinkImage);
    if (!image || await store.messagePreviewBody(...target) === null) return reply.code(404).send();
    return reply.type(image.contentType).send(Buffer.from(image.bytes));
  });
}
