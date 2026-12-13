import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the app ships the selected Ember recording", () => {
  const wav = readFileSync("ios/App/App/Ember.wav");
  assert.equal(createHash("sha256").update(wav).digest("hex"),
    "a58b2939c27051a732a6ee0906054e052153d6dbbd08b258203a1fe5b04cc216");
});

test("native sound preferences and eligible alerts", { skip: process.platform !== "darwin" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "eldstad-sound-"));
  try {
    const binary = join(dir, "test");
    execFileSync("xcrun", ["swiftc", "ios/App/App/NotificationSound.swift",
      "ios/App/App/NotificationPreviewKey.swift", "ios/App/App/WorkspaceOrigin.swift", "tests/main.swift", "-o", binary]);
    execFileSync(binary);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
