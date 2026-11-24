import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { createAttachmentStorage } from "./attachment-storage.js";

test("volume uploads replace interrupted writes and removal clears every path for the key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "eldstad-attachment-storage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createAttachmentStorage({ ELDSTAD_UPLOAD_DIR: directory });
  const key = randomUUID();
  const partial = join(directory, key + ".part");
  const contents = Buffer.from("Entire attachment");

  await writeFile(partial, "interrupted upload");
  await storage.put(key, contents);
  assert.deepEqual(await readdir(directory), [key]);
  assert.deepEqual(await buffer(await storage.open(key)), contents);

  await writeFile(partial, "another interrupted upload");
  await storage.delete(key);
  await storage.delete(key);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(storage.open(key), { code: "ENOENT" });
});

test("unsafe object keys and invalid explicit bucket configuration fail", async () => {
  const storage = createAttachmentStorage({});
  await assert.rejects(storage.put("../uploads", Buffer.from("data")), /Invalid attachment storage key/);
  await assert.rejects(storage.open("../uploads"), /Invalid attachment storage key/);
  await assert.rejects(storage.delete("../uploads"), /Invalid attachment storage key/);
  assert.throws(() => createAttachmentStorage({ ELDSTAD_S3_ENDPOINT: "https://example.test" }), /Set ELDSTAD_S3_BUCKET/);
  assert.throws(() => createAttachmentStorage({
    ELDSTAD_S3_BUCKET: "attachments", ELDSTAD_S3_ENDPOINT: "https://user@example.test",
  }), /ELDSTAD_S3_ENDPOINT/);
  assert.throws(() => createAttachmentStorage({
    ELDSTAD_S3_BUCKET: "attachments", ELDSTAD_S3_FORCE_PATH_STYLE: "invalid",
  }), /ELDSTAD_S3_FORCE_PATH_STYLE/);
});
