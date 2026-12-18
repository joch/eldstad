import assert from "node:assert/strict";
import test from "node:test";
import { readWorkspacePushRelayUrl } from "./workspace-push-relay.js";

test("Dash defaults to the official origin and allows loopback only in tests", () => {
  assert.equal(readWorkspacePushRelayUrl({}), "https://dash.eldstad.cloud");
  assert.equal(readWorkspacePushRelayUrl({ ELDSTAD_PUSH_RELAY_URL: " ", ELDSTAD_DISABLE_DASH: "false" }), "https://dash.eldstad.cloud");
  assert.equal(readWorkspacePushRelayUrl({ ELDSTAD_PUSH_RELAY_URL: "https://dash.eldstad.cloud/" }), "https://dash.eldstad.cloud");
  assert.equal(readWorkspacePushRelayUrl({ NODE_ENV: "test", ELDSTAD_PUSH_RELAY_URL: "http://127.0.0.1:4178/" }),
    "http://127.0.0.1:4178");
  for (const url of ["https://dash.eldstad.cloud.evil.test", "https://user@dash.eldstad.cloud", "https://dash.eldstad.cloud/redirect",
    "https://dash.eldstad.cloud?forward=1", "http://dash.eldstad.cloud", "http://127.0.0.1"]) {
    assert.throws(() => readWorkspacePushRelayUrl({ ELDSTAD_PUSH_RELAY_URL: url }), /official Eldstad push relay origin/);
  }
});

test("operator opt-out takes precedence over legacy relay configuration", () => {
  for (const url of [undefined, "https://dash.eldstad.cloud", "invalid"]) {
    assert.equal(readWorkspacePushRelayUrl({ ELDSTAD_DISABLE_DASH: "true", ELDSTAD_PUSH_RELAY_URL: url }), undefined);
  }
  assert.throws(() => readWorkspacePushRelayUrl({ ELDSTAD_DISABLE_DASH: "typo" }), /ELDSTAD_DISABLE_DASH/);
});
