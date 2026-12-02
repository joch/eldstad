import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchLinkImage, fetchLinkMetadata, parsePreviewUrl } from "./link-preview-fetch.js";

const article = new URL("https://example.com/articles/coffee");
const signal = new AbortController().signal;
const htmlHeaders = { "Content-Type": "text/html; charset=UTF-8" };

test("parses only public HTTP(S) preview URLs without credentials or queries", () => {
  assert.equal(parsePreviewUrl("https://example.com:443/article#notes")?.href, "https://example.com/article");
  assert.equal(parsePreviewUrl("http://example.com:80/")?.href, "http://example.com/");
  for (const value of [
    "ftp://example.com/article",
    "https://example.com:10443/article",
    "https://user@example.com/article",
    "https://example.com/article?ticket=secret",
    "https://example.com/article?",
    "https://localhost/article",
    "https://dev.internal./article",
    "http://127.0.0.1/article",
    "http://[::1]/article",
  ]) assert.equal(parsePreviewUrl(value), undefined, value);
});

test("extracts inert Open Graph metadata and chooses a validated image relative to the final page", async () => {
  const requests: string[] = [];
  const metadata = await fetchLinkMetadata(article, signal, async (target, options) => {
    requests.push(String(target));
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.referrerPolicy, "no-referrer");
    if (requests.length === 1) return new Response(null, { status: 302, headers: { Location: "/notes/coffee" } });
    return new Response(
      "<!doctype html><html><head>" +
      "<!-- <meta property=og:title content=Comment> -->" +
      "<script>const example = '<meta property=og:title content=Script>';</script>" +
      "<title>Generic document title</title>" +
      "<META CONTENT='Coffee &amp; sandwiches &#x2615;' PROPERTY='OG:TITLE'>" +
      "<meta name=twitter:title content='Generic Twitter title'>" +
      "<meta name=description content='A description with &lt;br&gt; &gt; Coffee'>" +
      "<meta property=og:site_name content='Example &#38; Co.'>" +
      "<meta property=og:image:secure_url content='https://example.com/signed.png?key=secret'>" +
      "<meta property=og:image content='images/coffee.png#crop'>" +
      "</head><body><meta property=og:description content='Body content'></body></html>",
      { headers: htmlHeaders },
    );
  });

  assert.deepEqual(requests, [article.href, "https://example.com/notes/coffee"]);
  assert.deepEqual(metadata, {
    url: "https://example.com/notes/coffee",
    title: "Coffee & sandwiches ☕",
    description: "A description with <br> > Coffee",
    siteName: "Example & Co.",
    imageUrl: "https://example.com/notes/images/coffee.png",
  });
});

test("falls back to the HTML title without retaining excess text", async () => {
  const metadata = await fetchLinkMetadata(article, signal, async () => new Response(
    "<head><title> Café\n&nbsp; noir </title><meta name=description content='" + "a".repeat(1_000) + "'></head>",
    { headers: htmlHeaders },
  ));
  assert.equal(metadata?.title, "Café noir");
  assert.equal(metadata?.description?.length, 330);
});

test("fetches media metadata from fixed oEmbed endpoints using only the public resource ID", async () => {
  const examples = [
    {
      input: "https://youtu.be/jNQXAC9IVRw?si=private&t=10#chapter",
      resource: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      endpoint: "https://www.youtube.com/oembed",
      image: "https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg",
      site: "YouTube",
      kind: "video",
    },
    {
      input: "https://open.spotify.com/intl-se/episode/11dFghVXANMlKmJXsNCbNl?si=private",
      resource: "https://open.spotify.com/episode/11dFghVXANMlKmJXsNCbNl",
      endpoint: "https://open.spotify.com/oembed",
      image: "https://i.scdn.co/image/artwork.jpg",
      site: "Spotify",
      kind: undefined,
    },
    {
      input: "https://player.vimeo.com/video/76979871?autoplay=1&token=private",
      resource: "https://vimeo.com/76979871",
      endpoint: "https://vimeo.com/api/oembed.json",
      image: "https://i.vimeocdn.com/video/123_640.jpg",
      site: "Vimeo",
      kind: "video",
    },
    {
      input: "https://m.soundcloud.com/forss/flickermood?utm_source=private#t=15",
      resource: "https://soundcloud.com/forss/flickermood",
      endpoint: "https://soundcloud.com/oembed",
      image: "https://i1.sndcdn.com/artworks-flickermood-t500x500.jpg",
      site: "SoundCloud",
      kind: undefined,
    },
  ];

  for (const { input, resource, endpoint, image, site, kind } of examples) {
    const requests: string[] = [];
    const metadata = await fetchLinkMetadata(new URL(input), signal, async (target, options) => {
      const url = new URL(String(target));
      requests.push(url.origin + url.pathname);
      assert.equal(url.searchParams.get("url"), resource);
      assert.doesNotMatch(url.href, /private|autoplay|chapter/);
      assert.equal(options?.redirect, "manual");
      assert.equal(options?.credentials, "omit");
      return Response.json({
        title: "  An example video ",
        author_name: "Example author",
        provider_name: "Untrusted provider name",
        html: "<iframe src='https://example.org/embed'></iframe>",
        thumbnail_url: site === "Vimeo" ? image + "?region=us" : image,
      });
    });
    assert.deepEqual(requests, [endpoint]);
    assert.deepEqual(metadata, {
      url: resource, title: "An example video", description: "Example author", siteName: site, imageUrl: image, kind,
    });
  }
});

test("oEmbed ignores redirects, oversized responses, and invalid metadata", async () => {
  const watch = new URL("https://www.youtube.com/watch?v=jNQXAC9IVRw");
  let requests = 0;
  assert.equal(await fetchLinkMetadata(watch, signal, async () => {
    requests++;
    return new Response(null, { status: 302, headers: { Location: "https://example.org/redirect" } });
  }), null);
  assert.equal(requests, 1);
  assert.equal(await fetchLinkMetadata(watch, signal, async () => Response.json({
    title: "large response", html: "x".repeat(200 * 1024),
  })), null);
  assert.equal(await fetchLinkMetadata(watch, signal, async () => Response.json({ title: 9 })), null);
  const metadata = await fetchLinkMetadata(watch, signal, async () => Response.json({
    title: "Video", thumbnail_url: "https://i.ytimg.com/image.jpg?token=private",
  }));
  assert.equal(metadata?.title, "Video");
  assert.equal(metadata?.imageUrl, undefined);
});

test("Apple Music song shares fetch the track page without forwarding share parameters", async () => {
  const url = new URL("https://music.apple.com/se/album/album-name/1765736374?i=1765736774&at=private#fragment");
  const requests: string[] = [];
  const metadata = await fetchLinkMetadata(url, signal, async (target) => {
    requests.push(String(target));
    if (requests.length === 1) {
      return new Response(null, { status: 301, headers: { Location: "/se/song/song-name/1765736774" } });
    }
    return new Response(
      "<head><meta property=og:title content='Song by Artist'>" +
      "<meta property=og:image:secure_url content='https://is1-ssl.mzstatic.com/image/art.jpg?l=sv-SE&amp;token=private'>" +
      "<meta property=og:image content='https://is1-ssl.mzstatic.com/image/art.jpg?l=sv-SE'></head>",
      { headers: htmlHeaders },
    );
  });
  assert.deepEqual(requests, [
    "https://music.apple.com/se/song/1765736774",
    "https://music.apple.com/se/song/song-name/1765736774",
  ]);
  assert.equal(metadata?.title, "Song by Artist");
  assert.equal(metadata?.imageUrl, "https://is1-ssl.mzstatic.com/image/art.jpg");
});

test("SoundCloud short links resolve to clean public resources before metadata is requested", async () => {
  const requests: string[] = [];
  const metadata = await fetchLinkMetadata(new URL("https://on.soundcloud.com/aS6HG?ref=clipboard"), signal, async (target) => {
    requests.push(String(target));
    if (requests.length === 1) {
      return new Response(null, { status: 302, headers: {
        Location: "https://soundcloud.com/forss/sets/favorites?si=share-id&utm_source=clipboard",
      } });
    }
    return Response.json({ title: "Favorites by Forss", author_name: "Forss" });
  });
  assert.deepEqual(requests.map((request) => new URL(request).origin + new URL(request).pathname), [
    "https://on.soundcloud.com/aS6HG", "https://soundcloud.com/oembed",
  ]);
  assert.equal(requests[0], "https://on.soundcloud.com/aS6HG");
  assert.equal(new URL(requests[1]!).searchParams.get("url"), "https://soundcloud.com/forss/sets/favorites");
  assert.equal(metadata?.title, "Favorites by Forss");
});

test("SoundCloud secret links and short links to private or unrelated destinations are skipped", async () => {
  const privateLink = "https://soundcloud.com/forss/flickermood/s-secret";
  assert.equal(parsePreviewUrl(privateLink), undefined);
  for (const location of [
    privateLink,
    "https://soundcloud.com/forss/flickermood?secret_token=secret",
    "https://example.org/forss/flickermood",
  ]) {
    const requests: string[] = [];
    const metadata = await fetchLinkMetadata(new URL("https://on.soundcloud.com/aS6HG"), signal, async (target) => {
      requests.push(String(target));
      return new Response(null, { status: 302, headers: { Location: location } });
    });
    assert.deepEqual(requests, ["https://on.soundcloud.com/aS6HG"]);
    assert.equal(metadata, null);
  }
});

test("unavailable SoundCloud tracks do not fall back to a generic site card", async () => {
  const requests: string[] = [];
  const metadata = await fetchLinkMetadata(new URL("https://soundcloud.com/forss/unavailable"), signal, async (target) => {
    requests.push(new URL(String(target)).pathname);
    return new Response(null, { status: 404 });
  });
  assert.deepEqual(requests, ["/oembed"]);
  assert.equal(metadata, null);
});

test("preserves quoted metadata and stops at the end of the head", async () => {
  const metadata = await fetchLinkMetadata(article, signal, async () => new Response(
    "<head><template><meta property=og:title content=Ignored></template>" +
    "<meta content='Tea > coffee < sometimes' PROPERTY=og:title />" +
    "<meta property=og:title content=Duplicate></head>" +
    "<meta name=description content=Ignored>",
    { headers: htmlHeaders },
  ));
  assert.equal(metadata?.title, "Tea > coffee < sometimes");
  assert.equal(metadata?.description, undefined);
});

test("finds the next complete tag and ignores truncated quoted markup", async () => {
  const metadata = await fetchLinkMetadata(article, signal, async () => new Response(
    '<head><meta name=description <title>Tea</title><meta name=description content="missing ' +
    "<meta name=description content=Ignored>",
    { headers: htmlHeaders },
  ));
  assert.equal(metadata?.title, "Tea");
  assert.equal(metadata?.description, undefined);
});

test("skips redirects outside the URL policy and stops redirect loops", async () => {
  const requests: string[] = [];
  const blocked = await fetchLinkMetadata(article, signal, async (target) => {
    requests.push(String(target));
    return new Response(null, { status: 302, headers: { Location: "http://localhost/" } });
  });
  assert.equal(blocked, null);
  assert.deepEqual(requests, [article.href]);

  const loop = await fetchLinkMetadata(article, signal, async (target) => {
    requests.push(String(target));
    return new Response(null, { status: 302, headers: { Location: article.href } });
  });
  assert.equal(loop, null);
  assert.equal(requests.length, 5); // One blocked redirect, then the initial URL and three redirect hops.
});

test("skips non-HTML content and metadata beyond the HTML read limit", async () => {
  const wrongType = await fetchLinkMetadata(article, signal, async () => new Response("<title>Text file</title>"));
  assert.equal(wrongType, null);

  const tooLate = await fetchLinkMetadata(article, signal, async () => new Response(
    " ".repeat(192 * 1_024) + "<title>Beyond the limit</title>",
    { headers: htmlHeaders },
  ));
  assert.equal(tooLate, null);

  const withinLimit = await fetchLinkMetadata(article, signal, async () => new Response(
    "<title>A page with a large body</title><body>" + " ".repeat(192 * 1_024),
    { headers: htmlHeaders },
  ));
  assert.equal(withinLimit?.title, "A page with a large body");
});

test("returns bounded raster images that match their declared format", async () => {
  const imageUrl = new URL("https://example.com/coffee.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/1sAAAAASUVORK5CYII=", "base64",
  );
  const image = await fetchLinkImage(imageUrl, signal, async () => new Response(png, {
    headers: { "Content-Type": "image/png" },
  }));
  assert.equal(image?.contentType, "image/png");
  assert.deepEqual(image?.bytes, Uint8Array.from(png));

  const mismatched = await fetchLinkImage(imageUrl, signal, async () => new Response(png, {
    headers: { "Content-Type": "image/jpeg" },
  }));
  assert.equal(mismatched, null);

  const svg = await fetchLinkImage(imageUrl, signal, async () => new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
    headers: { "Content-Type": "image/svg+xml" },
  }));
  assert.equal(svg, null);

  const oversized = new Uint8Array(512 * 1_024 + 1);
  oversized.set(png);
  const oversizedImage = await fetchLinkImage(imageUrl, signal, async () => new Response(oversized, {
    headers: { "Content-Type": "image/png" },
  }));
  assert.equal(oversizedImage, null);

  png.writeUInt32BE(8_192, 16);
  const oversizedDimensions = await fetchLinkImage(imageUrl, signal, async () => new Response(png, {
    headers: { "Content-Type": "image/png" },
  }));
  assert.equal(oversizedDimensions, null);
});

test("reads dimensions from JPEG and WebP thumbnails", async () => {
  const samples = [
    ["image/jpeg",
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q=="],
    ["image/webp", "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vv9UAA="],
  ];
  for (const [contentType, encoded] of samples) {
    const bytes = Buffer.from(encoded, "base64");
    const image = await fetchLinkImage(article, signal, async () => new Response(bytes, {
      headers: { "Content-Type": contentType },
    }));
    assert.equal(image?.contentType, contentType);
    assert.deepEqual(image?.bytes, Uint8Array.from(bytes));
  }
});
