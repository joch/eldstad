import assert from "node:assert/strict";
import test from "node:test";
import { listAiProviderModels } from "./ai-providers.js";

const provider = { baseUrl: "https://example.test/v3/compat", apiKey: "test-key" };

test("model catalog requests use the configured provider and expose only usable model IDs", async () => {
  const models = await listAiProviderModels(provider, new AbortController().signal, async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, `${provider.baseUrl}/models`);
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("authorization"), "Bearer test-key");
    return Response.json({ data: [
      { id: "dynamic/team-route", description: "Extra upstream metadata" },
      { id: "azure/gpt-5-mini" }, { id: "azure/gpt-5-mini" }, {}, { id: "x".repeat(201) }, { id: "  " },
    ] });
  });
  assert.deepEqual(models, ["azure/gpt-5-mini", "dynamic/team-route"]);
});

test("model catalog errors omit the upstream response body", async () => {
  await assert.rejects(listAiProviderModels(provider, new AbortController().signal, async () =>
    Response.json({ error: "private upstream data test-key" }, { status: 403 })),
  { message: "The provider did not return a model catalog." });
});
