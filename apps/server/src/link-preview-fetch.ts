import { isIP } from "node:net";
import { publicMediaPreviewLink, soundCloudLinkHasSecret } from "@eldstad/protocol";
import { Agent, Dispatcher1Wrapper } from "undici";
import { isPublicAddress, publicAddressLookup } from "./public-address.js";

const maxUrlLength = 2_048;
const maxRedirects = 3;
const maxHtmlBytes = 192 * 1024;
const maxOEmbedBytes = 32 * 1024;
const maxImageBytes = 512 * 1024;
const timeoutMs = 4_500;
const localHostname = /(?:^|\.)(?:localhost|local|internal|home\.arpa|lan|onion)$/;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

// Node's fetch uses the legacy dispatcher callbacks.
const dispatcher = new Dispatcher1Wrapper(new Agent({
  connect: { lookup: publicAddressLookup("Link previews require a public address."), timeout: timeoutMs },
}));

export function parsePreviewUrl(value: string): URL | undefined {
  if (value.length > maxUrlLength || !/^https?:\/\//i.test(value) || /[\x00-\x1f\x7f]/.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.port || url.username || url.password) return;
  url.hash = "";
  // A query string can carry an invitation, signed URL, or other credential.
  if (url.href.includes("?") || url.href.length > maxUrlLength || soundCloudLinkHasSecret(url)) return;

  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(hostname) ? !isPublicAddress(hostname) : !hostname.includes(".") || localHostname.test(hostname)) return;
  return url;
}

type LinkMetadata = {
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  imageUrl?: string;
  kind?: "video";
};

function requestPublic(url: URL, accept: string, signal: AbortSignal, transport: typeof fetch) {
  signal.throwIfAborted();
  const options = {
    headers: { accept },
    credentials: "omit",
    redirect: "manual",
    referrerPolicy: "no-referrer",
    dispatcher,
    signal,
  } as const;
  return transport(url, options);
}

async function fetchPublic(url: URL, accept: string, signal: AbortSignal, transport: typeof fetch) {
  let target = parsePreviewUrl(url.href);
  for (let redirects = 0; target && redirects <= maxRedirects; redirects++) {
    const response = await requestPublic(target, accept, signal, transport);
    if (!redirectStatuses.has(response.status)) return { response, url: target };
    await discard(response);
    const location = response.headers.get("location");
    const nextUrl = location && URL.parse(location, target);
    target = nextUrl ? parsePreviewUrl(nextUrl.href) : undefined;
  }
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined);
}

async function readBody(response: Response, limit: number, signal: AbortSignal, allowPrefix = false) {
  if (!response.body || (!allowPrefix && Number(response.headers.get("content-length")) > limit)) {
    await discard(response);
    return null;
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const result = await reader.read();
      if (result.done) return bytes.slice(0, offset);
      const remaining = limit - offset;
      if (!allowPrefix && result.value.length > remaining) return null;
      const chunk = result.value.subarray(0, remaining);
      bytes.set(chunk, offset);
      offset += chunk.length;
      if (allowPrefix && offset === limit) return bytes;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const mediaProviders = {
  youtube: { endpoint: "https://www.youtube.com/oembed?format=json", siteName: "YouTube" },
  spotify: { endpoint: "https://open.spotify.com/oembed", siteName: "Spotify" },
  vimeo: { endpoint: "https://vimeo.com/api/oembed.json", siteName: "Vimeo" },
  soundcloud: { endpoint: "https://soundcloud.com/oembed?format=json", siteName: "SoundCloud" },
} as const;

async function resolveSoundCloudShare(url: URL, signal: AbortSignal, transport: typeof fetch) {
  const response = await requestPublic(url, "text/html", signal, transport);
  const location = response.headers.get("location");
  await discard(response);
  if (!redirectStatuses.has(response.status) || !location) return;
  const destination = URL.parse(location, url);
  if (!destination) return;
  const media = publicMediaPreviewLink(destination);
  // Short URLs are opaque. Resolve just one hop and only use a public SoundCloud destination.
  if (media?.provider === "soundcloud" && media.url.hostname === "soundcloud.com") return media.url;
}

async function fetchMediaMetadata(
  provider: keyof typeof mediaProviders, url: URL, signal: AbortSignal, transport: typeof fetch,
): Promise<LinkMetadata | null> {
  const { endpoint, siteName } = mediaProviders[provider];
  // Only the canonical resource URL is sent to a fixed endpoint. Never follow its redirects.
  const target = new URL(endpoint);
  target.searchParams.set("url", url.href);
  const response = await requestPublic(target, "application/json", signal, transport);
  if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await discard(response);
    return null;
  }
  const bytes = await readBody(response, maxOEmbedBytes, signal);
  if (!bytes) return null;

  const data = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
  if (typeof data?.title !== "string") return null;
  const title = normalizePreviewText(data.title, 180);
  if (!title) return null;
  const description = typeof data.author_name === "string" ? normalizePreviewText(data.author_name, 330) || undefined : undefined;
  const image = typeof data.thumbnail_url === "string" ? URL.parse(data.thumbnail_url) : null;
  if (provider === "vimeo" && image?.hostname === "i.vimeocdn.com") image.searchParams.delete("region");

  return {
    url: url.href, title, description, siteName,
    imageUrl: image && image.protocol === "https:" ? parsePreviewUrl(image.href)?.href : undefined,
    kind: provider === "youtube" || provider === "vimeo" ? "video" : undefined,
  };
}

export async function fetchLinkMetadata(
  url: URL,
  signal: AbortSignal,
  transport: typeof fetch = globalThis.fetch,
): Promise<LinkMetadata | null> {
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const media = publicMediaPreviewLink(url);
    let resource = media?.url ?? url;
    if (media?.provider === "soundcloud" && resource.hostname === "on.soundcloud.com") {
      const resolved = await resolveSoundCloudShare(resource, deadline, transport);
      if (!resolved) return null;
      resource = resolved;
    }
    if (media && media.provider !== "apple-music") {
      const metadata = await fetchMediaMetadata(media.provider, resource, deadline, transport).catch(() => null);
      if (metadata || media.provider === "youtube" || media.provider === "soundcloud") return metadata;
    }
    const result = await fetchPublic(resource, "text/html, application/xhtml+xml", deadline, transport);
    if (!result) return null;
    const contentType = result.response.headers.get("content-type");
    if (result.response.status !== 200 || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType ?? "")) {
      await discard(result.response);
      return null;
    }
    const bytes = await readBody(result.response, maxHtmlBytes, deadline, true);
    if (!bytes) return null;

    const charset = /;\s*charset\s*=\s*["']?([\w-]+)/i.exec(contentType ?? "")?.[1];
    let decoder = new TextDecoder();
    if (charset) {
      try {
        decoder = new TextDecoder(charset);
      } catch {
        // Some servers send an unsupported charset. Fall back to UTF-8.
      }
    }
    return extractMetadata(result.url, decoder.decode(bytes));
  } catch {
    return null;
  }
}

const namedEntities = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "],
  ["ndash", "–"], ["mdash", "—"], ["lsquo", "‘"], ["rsquo", "’"], ["ldquo", "“"], ["rdquo", "”"],
  ["hellip", "…"], ["copy", "©"], ["reg", "®"], ["trade", "™"],
]);

function decodeEntities(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (!name.startsWith("#")) return namedEntities.get(name.toLowerCase()) ?? entity;
    const isHex = name[1]?.toLowerCase() === "x";
    const code = Number.parseInt(name.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : entity;
  });
}

function previewText(value: string, maxCharacters: number): string {
  return normalizePreviewText(decodeEntities(value), maxCharacters);
}

function normalizePreviewText(value: string, maxCharacters: number): string {
  const normalized = value.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim();
  return Array.from(normalized).slice(0, maxCharacters).join("");
}

const metadataNames = new Set([
  "og:title", "twitter:title", "og:description", "twitter:description", "description", "og:site_name",
  "og:image:secure_url", "og:image", "twitter:image", "twitter:image:src",
]);

function tagEnd(html: string, start: number): number {
  let quote: string | undefined;
  for (let offset = start; offset < html.length; offset++) {
    const character = html[offset];
    if (quote) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "<" || character === ">") {
      return offset;
    }
  }
  return html.length;
}

function extractMetadata(url: URL, html: string): LinkMetadata | null {
  const metadata = new Map<string, string>();
  let titleTag = "";
  const tagStart = /<(\/?)([a-z][\w:-]*)/iy;
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor);
    if (start === -1) break;
    cursor = start + 1;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end === -1) break;
      cursor = end + 3;
      continue;
    }

    // Read the name and attributes separately so a malformed tag cannot cause a rescan.
    tagStart.lastIndex = start;
    const tag = tagStart.exec(html);
    if (!tag) continue;
    const attributesStart = tagStart.lastIndex;
    const end = tagEnd(html, attributesStart);
    cursor = end;
    if (html[end] !== ">") continue;
    cursor++;

    const name = tag[2].toLowerCase();
    if ((name === "head" && tag[1]) || (name === "body" && !tag[1])) break;
    if (tag[1]) continue;

    if (name === "title" || name === "script" || name === "style" || name === "template" || name === "noscript") {
      const closingTag = new RegExp("</" + name + "\\s*>", "gi");
      closingTag.lastIndex = cursor;
      const closing = closingTag.exec(html);
      if (!closing) break;
      if (name === "title" && !titleTag) titleTag = html.slice(cursor, closing.index);
      cursor = closingTag.lastIndex;
      continue;
    }
    if (name !== "meta") continue;

    const attributes = new Map<string, string>();
    for (const attribute of html.slice(attributesStart, end).matchAll(/([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
      const key = attribute[1].toLowerCase();
      if (!attributes.has(key)) attributes.set(key, attribute[2] ?? attribute[3] ?? attribute[4] ?? "");
    }
    const key = (attributes.get("property") || attributes.get("name"))?.trim().toLowerCase();
    const content = attributes.get("content");
    if (key && content?.trim() && metadataNames.has(key) && !metadata.has(key)) metadata.set(key, content);
  }

  const title = previewText(metadata.get("og:title") ?? "", 180)
    || previewText(metadata.get("twitter:title") ?? "", 180)
    || previewText(titleTag, 180);
  if (!title) return null;

  const description = previewText(metadata.get("og:description") ?? "", 330)
    || previewText(metadata.get("twitter:description") ?? "", 330)
    || previewText(metadata.get("description") ?? "", 330)
    || undefined;
  const siteName = previewText(metadata.get("og:site_name") ?? "", 80) || undefined;
  let imageUrl: string | undefined;
  for (const key of ["og:image:secure_url", "og:image", "twitter:image", "twitter:image:src"]) {
    const value = metadata.get(key);
    if (!value) continue;
    const image = URL.parse(decodeEntities(value).trim(), url);
    if (image) {
      // Some Apple Music artwork includes a display locale. The artwork also works without it.
      if (url.origin === "https://music.apple.com" && /^is\d+-ssl\.mzstatic\.com$/.test(image.hostname)) {
        image.searchParams.delete("l");
      }
      imageUrl = parsePreviewUrl(image.href)?.href;
    }
    if (imageUrl) break;
  }
  return { url: url.href, title, description, siteName, imageUrl };
}

const imageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
type ImageType = typeof imageTypes[number];

function isImageType(value: string): value is ImageType {
  return imageTypes.some((type) => type === value);
}

export async function fetchLinkImage(
  url: URL,
  signal: AbortSignal,
  transport: typeof fetch = globalThis.fetch,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: ImageType } | null> {
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const result = await fetchPublic(url, imageTypes.join(", "), deadline, transport);
    if (!result) return null;
    const contentType = result.response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
    if (result.response.status !== 200 || !isImageType(contentType)) {
      await discard(result.response);
      return null;
    }
    const bytes = await readBody(result.response, maxImageBytes, deadline);
    if (!bytes || !hasImageDimensions(bytes, contentType)) return null;
    return { bytes, contentType };
  } catch {
    return null;
  }
}

const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function hasImageDimensions(bytes: Uint8Array, contentType: ImageType): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width: number;
  let height: number;
  switch (contentType) {
    case "image/png":
      if (bytes.length < 33 || !pngSignature.every((byte, index) => bytes[index] === byte) ||
          view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return false; // IHDR
      width = view.getUint32(16);
      height = view.getUint32(20);
      break;
    case "image/jpeg": {
      const dimensions = jpegDimensions(bytes, view);
      if (!dimensions) return false;
      ({ width, height } = dimensions);
      break;
    }
    case "image/webp": {
      const dimensions = webpDimensions(bytes, view);
      if (!dimensions) return false;
      ({ width, height } = dimensions);
      break;
    }
  }
  return width > 0 && height > 0 && width <= 4_096 && height <= 4_096 && width * height <= 12_000_000;
}

function jpegDimensions(bytes: Uint8Array, view: DataView) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || marker === 0xd9 || marker === 0xda) return;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (jpegFrameMarkers.has(marker) && length >= 8) {
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
    }
    offset += length;
  }
}

function webpDimensions(bytes: Uint8Array, view: DataView) {
  if (bytes.length < 25 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 || // RIFF, WEBP
      view.getUint32(4, true) !== bytes.length - 8) return;
  const chunkLength = view.getUint32(16, true);
  if (chunkLength > bytes.length - 20) return;

  switch (view.getUint32(12)) {
    case 0x56503858: // VP8X
      if (chunkLength !== 10) return;
      return {
        width: 1 + view.getUint16(24, true) + (bytes[26] << 16),
        height: 1 + view.getUint16(27, true) + (bytes[29] << 16),
      };
    case 0x56503820: // VP8
      if (chunkLength < 10 || (bytes[20] & 1) !== 0 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return;
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    case 0x5650384c: { // VP8L
      if (chunkLength < 5 || bytes[20] !== 0x2f) return;
      const packed = view.getUint32(21, true);
      return { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
    }
  }
}
