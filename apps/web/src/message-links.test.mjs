import assert from "node:assert/strict";
import { test } from "node:test";
import { firstPreviewLink, httpLinkSpans } from "@eldstad/protocol";

test("bare link spans keep balanced punctuation and retain clickable queries and anchors", () => {
  const body = "👋 See (https://example.com/A_(B)), or https://example.org/?view=full#section.";
  assert.deepEqual(httpLinkSpans(body).map(({ start, end, url }) => [body.slice(start, end), url]), [
    ["https://example.com/A_(B)", "https://example.com/A_(B)"],
    ["https://example.org/?view=full#section", "https://example.org/?view=full#section"],
  ]);
});

test("previews use the actual formatted destination and skip code and query-bearing links", () => {
  const body = [
    "`https://example.org/inline`",
    "```",
    "https://example.org/fenced",
    "```",
    "https://example.org/?view=full",
    "[https://example.org/label](https://example.com/destination#heading)",
    "https://example.org/later",
  ].join("\n");
  assert.equal(firstPreviewLink(body), "https://example.com/destination#heading");
  assert.equal(firstPreviewLink(body, (url) => !url.includes("example.com")), "https://example.org/later");
  assert.equal(firstPreviewLink("https://reader:pass@example.com/ https://example.com/?share=example"), undefined);
});
