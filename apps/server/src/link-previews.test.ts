import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import { registerLinkPreviews } from "./link-previews.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

test("removing a preview suppresses pending metadata and image responses", { timeout: 5_000 }, async (t) => {
  const channelId = randomUUID();
  const metadataMessage = randomUUID();
  const imageMessage = randomUUID();
  const removed = new Set<string>();
  const store = {
    async messagePreviewBody(_userId: string, _channelId: string, messageId: string) {
      return removed.has(messageId) ? null : "See https://example.com/article";
    },
    async removeMessageLinkPreview(_userId: string, _channelId: string, messageId: string) {
      removed.add(messageId);
    },
  };
  const app = Fastify();

  const metadataStarted = deferred<void>();
  const imageStarted = deferred<void>();
  const metadata = deferred<Response>();
  const image = deferred<Response>();
  t.after(async () => {
    metadata.resolve(Response.error());
    image.resolve(Response.error());
    await app.close();
  });
  registerLinkPreviews(app, store, "https://eldstad.example.com", async () => ({
    id: "author", name: "Author", email: "author@example.com",
  }));
  const fetch = t.mock.method(globalThis, "fetch", (target: URL) => {
    if (target.pathname === "/article") {
      metadataStarted.resolve();
      return metadata.promise;
    }
    imageStarted.resolve();
    return image.promise;
  });
  const previewPath = (messageId: string) => `/api/chat/channels/${channelId}/messages/${messageId}/link-preview/0`;

  const pendingMetadata = app.inject({ url: previewPath(metadataMessage) });
  await metadataStarted.promise;
  assert.equal((await app.inject({ method: "DELETE", url: previewPath(metadataMessage) })).statusCode, 204);
  metadata.resolve(new Response(
    '<title>Article</title><meta property="og:image" content="/article.png">',
    { headers: { "Content-Type": "text/html" } },
  ));
  assert.deepEqual((await pendingMetadata).json(), { preview: null });
  assert.deepEqual((await app.inject({ url: previewPath(metadataMessage) })).json(), { preview: null });

  const otherMetadata = await app.inject({ url: previewPath(imageMessage) });
  assert.equal(otherMetadata.json().preview.title, "Article");
  assert.equal(otherMetadata.json().preview.hasImage, true);
  const pendingImage = app.inject({ url: previewPath(imageMessage) + "/image" });
  await imageStarted.promise;
  assert.equal((await app.inject({ method: "DELETE", url: previewPath(imageMessage) })).statusCode, 204);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/1sAAAAASUVORK5CYII=", "base64",
  );
  image.resolve(new Response(png, { headers: { "Content-Type": "image/png" } }));
  assert.equal((await pendingImage).statusCode, 404);
  assert.equal((await app.inject({ url: previewPath(imageMessage) + "/image" })).statusCode, 404);
  assert.equal(fetch.mock.callCount(), 2);
});
