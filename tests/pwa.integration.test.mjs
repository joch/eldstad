import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "./demo-api.mjs";

test("Eldstad serves an installable manifest, app icons, and a root-scoped service worker", async () => {
  const root = await request("/", { headers: { Accept: "text/html" } });
  assert.equal(root.status, 200);
  assert.match(await root.text(), /rel="manifest"\s+href="\/manifest\.webmanifest"/);

  const manifestResponse = await request("/manifest.webmanifest");
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get("content-type"), /json/);
  const manifest = await manifestResponse.json();
  assert.equal(manifest.name, "Eldstad");
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  for (const [size, purpose] of [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]) {
    const icon = manifest.icons.find((entry) => entry.sizes === size && (entry.purpose ?? "any").split(" ").includes(purpose));
    assert.ok(icon?.src.startsWith("/"), `missing local ${size} ${purpose} icon`);
    const image = await request(icon.src);
    assert.equal(image.status, 200);
    assert.match(image.headers.get("content-type"), /^image\/png/);
    const bytes = Buffer.from(await image.arrayBuffer());
    const [width, height] = size.split("x").map(Number);
    assert.equal(bytes.readUInt32BE(16), width);
    assert.equal(bytes.readUInt32BE(20), height);
  }
  const worker = await request("/sw.js");
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type"), /javascript/);
});
