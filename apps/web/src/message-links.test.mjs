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
    "https://music.apple.com/se/album/dancing-queen/1765736374?i=1765736774&at=share-id",
    "https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb?ls=1",
    "https://soundcloud.com/forss/flickermood?utm_source=clipboard#t=15",
    "https://m.soundcloud.com/dan-fallon-2/sets/bloom-where-the-wind-falls?si=share-id",
    "https://on.soundcloud.com/aS6HG?ref=clipboard",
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
    "https://music.apple.com.example.org/us/song/1765736774?ls=1",
    "https://music.apple.com/us/album/1765736374?i=1765736774&i=1765736775",
    "https://music.apple.com/us/album/1765736374?i=invalid",
    "https://music.apple.com/us/library/playlist/p.secret?ls=1",
    "https://soundcloud.com/forss/flickermood/s-secret",
    "https://soundcloud.com/forss/sets/favorites/s-secret",
    "https://soundcloud.com/forss/flickermood?secret_token=secret",
    "https://on.soundcloud.com/aS6HG?secret_token=secret",
  ]) assert.equal(firstPreviewLink(`${url} https://example.org/article`), "https://example.org/article", url);
});
