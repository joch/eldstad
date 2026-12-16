import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { continueInBrowser } from "./native-google.ts";

test("the browser receives only the launch URL and state, and exchange proves the original challenge", async () => {
  let start;
  const url = "https://workspace.test/api/auth/google/browser?ticket=example";
  const browser = { async postMessage(message) {
    assert.deepEqual(message, { url, state: start.state });
    return { code: "one-time" };
  } };
  const result = await continueInBrowser(browser, new AbortController().signal,
    async input => { start = input; return { url }; },
    async ({ code, verifier }) => {
      assert.equal(code, "one-time");
      assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
      assert.notEqual(start.state, verifier);
      assert.equal(createHash("sha256").update(verifier).digest("base64url"), start.challenge);
      return { url: "/" };
    });
  assert.deepEqual(result, { url: "/" });
});

test("cancelled and abandoned attempts never exchange a code", async () => {
  const controller = new AbortController();
  const run = postMessage => continueInBrowser({ postMessage }, controller.signal,
    async () => ({ url: "https://workspace.test/" }), () => assert.fail("unexpected exchange"));
  assert.deepEqual(await run(async () => ({ error: "cancelled" })), { error: "cancelled" });
  await assert.rejects(run(async () => {
    controller.abort();
    return { code: "late" };
  }), { name: "AbortError" });
});
