import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { createAttachmentStorage } from "./attachment-storage.js";
import { streamPublishedAttachment } from "./attachments.js";

test("published videos support playback probes, seeking and full downloads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "eldstad-video-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createAttachmentStorage({ ELDSTAD_UPLOAD_DIR: directory });
  const key = randomUUID();
  await storage.put(key, Buffer.from("0123456789"));
  const attachment = { id: randomUUID(), name: "test.mp4", size: 10, contentType: "video/mp4", preview: true };
  const app = Fastify();
  t.after(() => app.close());
  app.get("/:mode", (request, reply) =>
    streamPublishedAttachment(request, reply, storage, { attachment, key }, request.url === "/preview"));

  for (const [range, expected, body] of [
    ["bytes=0-1", "bytes 0-1/10", "01"],
    ["bytes=6-", "bytes 6-9/10", "6789"],
    ["bytes=8-99", "bytes 8-9/10", "89"],
    ["bytes=-3", "bytes 7-9/10", "789"],
  ]) {
    const response = await app.inject({ url: "/preview", headers: { range } });
    assert.equal(response.statusCode, 206);
    assert.equal(response.headers["accept-ranges"], "bytes");
    assert.equal(response.headers["content-range"], expected);
    assert.equal(response.headers["content-length"], String(body.length));
    assert.equal(response.headers["content-type"], "video/mp4");
    assert.equal(response.body, body);
  }

  for (const range of ["bytes=10-", "bytes=-0"]) {
    const response = await app.inject({ url: "/preview", headers: { range } });
    assert.equal(response.statusCode, 416);
    assert.equal(response.headers["content-range"], "bytes */10");
  }

  for (const options of [
    { url: "/preview" },
    { url: "/preview", headers: { range: "bytes=0-1,5-6" } },
    { url: "/preview", headers: { range: "bytes=1-2", "if-range": '"unknown"' } },
    { url: "/download", headers: { range: "bytes=0-1" } },
  ]) {
    const response = await app.inject(options);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-range"], undefined);
    assert.equal(response.body, "0123456789");
  }
});
