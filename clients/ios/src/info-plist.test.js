import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the Apple app declares only exempt encryption", { skip: process.platform !== "darwin" }, () => {
  const plist = fileURLToPath(new URL("../ios/App/App/Info.plist", import.meta.url));
  const value = execFileSync("plutil", [
    "-extract", "ITSAppUsesNonExemptEncryption", "raw", "-expect", "bool", "-o", "-", plist,
  ], { encoding: "utf8" });
  assert.equal(value.trim(), "false");
});
