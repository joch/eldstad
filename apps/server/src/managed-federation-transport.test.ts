import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { ManagedFederationTransport } from "./managed-federation-transport.js";

test("managed federation refuses an unapproved destination before starting a request", async (t) => {
  const pool = new Pool();
  t.after(() => pool.end());
  const query = t.mock.method(pool, "query", () => { throw new Error("Request setup should not run."); });
  const configured = {
    id: "a9b9f8aa-86d1-49a8-98a8-65beddf1cc66",
    origin: "https://configured-peer.example.test",
    secret: "synthetic test credential",
  };
  const transport = new ManagedFederationTransport(pool, [configured]);
  const path = "/api/federation/v2/control";

  await assert.rejects(transport.request({ id: configured.id, origin: "https://approved-peer.example.test" }, path, {}),
    { status: 503, code: "federation_peer_mismatch" });
  await assert.rejects(transport.request({ id: "4ccd8921-ffa7-404c-9640-45a2ae19cfc7", origin: configured.origin }, path, {}),
    { status: 503 });
  assert.equal(query.mock.callCount(), 0);
});
