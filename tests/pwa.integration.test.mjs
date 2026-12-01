import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "./demo-api.mjs";

async function assertPng(path, size) {
  const image = await request(path);
  assert.equal(image.status, 200);
  assert.match(image.headers.get("content-type"), /^image\/png/);
  const bytes = Buffer.from(await image.arrayBuffer());
  const [width, height] = size.split("x").map(Number);
  assert.equal(bytes.readUInt32BE(16), width);
  assert.equal(bytes.readUInt32BE(20), height);
}

test("Eldstad serves an installable manifest, app icons, and a root-scoped service worker", async () => {
  const root = await request("/", { headers: { Accept: "text/html" } });
  assert.equal(root.status, 200);
  const html = await root.text();
  assert.match(html, /rel="manifest"\s+href="\/manifest\.webmanifest"/);
  const touchIcon = html.match(/rel="apple-touch-icon"\s+sizes="180x180"\s+href="(\/[^"\s]+)"/)?.[1];
  assert.ok(touchIcon, "missing local 180x180 Apple touch icon");
  await assertPng(touchIcon, "180x180");

  const manifestResponse = await request("/manifest.webmanifest");
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get("content-type"), /json/);
  const manifest = await manifestResponse.json();
  assert.equal(manifest.name, "Eldstad");
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  for (const [size, purpose] of [["192x192", "any"], ["512x512", "any"], ["1024x1024", "maskable"]]) {
    const icon = manifest.icons.find((entry) => entry.sizes === size && (entry.purpose ?? "any").split(" ").includes(purpose));
    assert.ok(icon?.src.startsWith("/"), `missing local ${size} ${purpose} icon`);
    await assertPng(icon.src, size);
  }
  const worker = await request("/sw.js");
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type"), /javascript/);
});
