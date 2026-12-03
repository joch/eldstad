import assert from "node:assert/strict";
import http2 from "node:http2";
import { syncBuiltinESMExports } from "node:module";

const fixture = new URL(process.env.ELDSTAD_NATIVE_PUSH_FIXTURE_URL);
assert.equal(fixture.href, `http://127.0.0.1:${fixture.port}/`);

// Keep production pointed at APNs. Only the child process in this test rewrites its provider connection.
const connect = http2.connect;
http2.connect = (authority, ...options) => {
  assert.equal(new URL(authority).href, "https://api.push.apple.com/");
  return connect(fixture, ...options);
};
syncBuiltinESMExports();
