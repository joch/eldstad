import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCommunityMessage } from "./store-community.js";

test("community link policy follows clickable message links", () => {
  for (const body of ["[visit](https:example.test)", "[visit](https:/example.test:8443/?query=1)", "https://example.test"]) {
    assert.throws(() => checkCommunityMessage(body, []), { statusCode: 403 });
  }
  assert.throws(() => checkCommunityMessage("@Norahttps://example.test", [
    { kind: "user", id: "nora", start: 0, end: 5 },
  ]), { statusCode: 403 });
  assert.doesNotThrow(() => checkCommunityMessage("Documentation example: `https://example.test`", []));
});
