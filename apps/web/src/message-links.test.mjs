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

test("previews recognize shared public media links and keep their original destinations", () => {
  for (const url of [
    "https://www.youtube.com/watch?v=jNQXAC9IVRw&t=10s",
    "https://youtu.be/jNQXAC9IVRw?si=share-id",
    "https://m.youtube.com/shorts/jNQXAC9IVRw?feature=share",
    "https://www.youtube.com/live/jNQXAC9IVRw?si=share-id",
    "https://open.spotify.com/intl-se/track/11dFghVXANMlKmJXsNCbNl?si=share-id",
    "https://player.vimeo.com/video/76979871?autoplay=1",
  ]) {
    assert.equal(firstPreviewLink(`[Watch](${url})`), url);
    assert.equal(firstPreviewLink(`Shared (${url}).`), url);
  }
});

test("preview exceptions for media URLs require known hosts and valid public resource IDs", () => {
  for (const url of [
    "https://youtube.com.example.org/watch?v=jNQXAC9IVRw",
    "https://www.youtube.com/redirect?v=jNQXAC9IVRw",
    "https://www.youtube.com/watch?v=secret",
    "https://www.youtube.com/watch?v=jNQXAC9IVRw&v=M7lc1UVf-VE",
    "https://www.youtube.com:8443/watch?v=jNQXAC9IVRw",
    "https://open.spotify.com/track/not-a-track?si=secret",
    "https://vimeo.com/76979871/private-id?share=copy",
    "https://player.vimeo.com/video/76979871?h=private-id",
  ]) assert.equal(firstPreviewLink(`${url} https://example.org/article`), "https://example.org/article", url);
});
