import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the app ships the selected Ember recording", () => {
  const wav = readFileSync("ios/App/App/Ember.wav");
  assert.equal(createHash("sha256").update(wav).digest("hex"),
    "a58b2939c27051a732a6ee0906054e052153d6dbbd08b258203a1fe5b04cc216");
});

test("native sounds, chat preview decryption and destinations", { skip: process.platform !== "darwin" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "eldstad-sound-"));
  try {
    const binary = join(dir, "test");
    execFileSync("xcrun", ["swiftc", "ios/App/App/NotificationSound.swift",
      "ios/App/App/NotificationPreviewKey.swift", "ios/App/App/WorkspaceOrigin.swift", "tests/main.swift", "-o", binary]);
    const { encryptNativePushPreview } = await import("../../../apps/server/src/native-push-preview.ts");
    const { privateKey } = generateKeyPairSync("x25519");
    const { x, d } = privateKey.export({ format: "jwk" });
    const origin = "https://chat.example.org";
    const workspaceId = randomUUID();
    const alerts = [];
    for (const title of ["#general", "Direct message", "Thread reply", "Mention"]) {
      const path = `/messages/${randomUUID()}`;
      const reference = randomUUID();
      const content = { key: x, title, body: "Synthetic 👋" };
      alerts.push({ origin, path, preview: encryptNativePushPreview(content, origin, path) },
        { workspaceId, reference, preview: encryptNativePushPreview(content, workspaceId, reference, "relay") });
    }
    execFileSync(binary, { input: JSON.stringify({ key: Buffer.from(d, "base64url").toString("base64"), alerts }) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
