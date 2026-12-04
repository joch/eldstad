import assert from "node:assert/strict";
import test from "node:test";
import { readWorkspacePushRelayUrl } from "./workspace-push-relay.js";

test("the workspace relay is opt-in and limited to the official origin outside test fixtures", () => {
  assert.equal(readWorkspacePushRelayUrl({}), undefined);
  assert.equal(readWorkspacePushRelayUrl({ ELDSTAD_PUSH_RELAY_URL: "https://push.eldstad.cloud/" }), "https://push.eldstad.cloud");
  assert.equal(readWorkspacePushRelayUrl({ NODE_ENV: "test", ELDSTAD_PUSH_RELAY_URL: "http://127.0.0.1:4178/" }),
    "http://127.0.0.1:4178");
  for (const url of ["https://push.eldstad.cloud.evil.test", "https://user@push.eldstad.cloud", "https://push.eldstad.cloud/redirect",
    "https://push.eldstad.cloud?forward=1", "http://push.eldstad.cloud", "http://127.0.0.1"]) {
    assert.throws(() => readWorkspacePushRelayUrl({ ELDSTAD_PUSH_RELAY_URL: url }), /official Eldstad push relay origin/);
  }
});
