export type MediaPreviewLink = {
  provider: "youtube" | "spotify" | "vimeo" | "apple-music" | "soundcloud";
  url: URL;
};

const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
const youtubeId = /^[\w-]{11}$/;
const spotifyPath = /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?((?:track|album|artist|playlist|show|episode)\/[A-Za-z\d]{22})\/?$/;
const appleMusicPath = /^\/([a-z]{2})\/(album|song|artist|playlist)\/(?:[^/]+\/)?([^/]+)\/?$/;
const appleMusicCatalogId = /^\d{1,15}$/;
const appleMusicPlaylistId = /^pl\.[\w-]{8,80}$/;
const soundCloudHosts = new Set(["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"]);
const soundCloudShortHost = "on.soundcloud.com";
const soundCloudPath = /^\/([\w-]+(?:\/(?:sets\/)?[\w-]+)?)\/?$/;
const soundCloudShortPath = /^\/([a-z\d]{4,32})\/?$/i;
const vimeoPath = /^\/(\d{1,15})\/?$/;
const vimeoPaths = new Map([
  ["vimeo.com", vimeoPath], ["www.vimeo.com", vimeoPath], ["player.vimeo.com", /^\/video\/(\d{1,15})\/?$/],
]);

function youtubeVideoId(url: URL) {
  if (url.hostname === "youtu.be") return /^\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  if (url.pathname === "/watch") {
    const ids = url.searchParams.getAll("v");
    if (ids.length === 1 && youtubeId.test(ids[0]!)) return ids[0];
    return;
  }
  return /^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
}

function appleMusicPreviewUrl(url: URL): URL | undefined {
  const [, storefront, type, id] = appleMusicPath.exec(url.pathname) ?? [];
  if (!storefront || !type || !id) return;
  const validId = type === "playlist" ? appleMusicPlaylistId : appleMusicCatalogId;
  if (!validId.test(id)) return;

  // Apple Music sometimes shares a song as an album URL with a selected track.
  const trackIds = url.searchParams.getAll("i");
  if (type === "album" && trackIds.length) {
    const [trackId] = trackIds;
    if (trackIds.length !== 1 || !trackId || !appleMusicCatalogId.test(trackId)) return;
    return new URL(`https://music.apple.com/${storefront}/song/${trackId}`);
  }
  return new URL(`https://music.apple.com/${storefront}/${type}/${id}`);
}

export function soundCloudLinkHasSecret(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, "");
  if (!soundCloudHosts.has(host) && host !== soundCloudShortHost) return false;
  if (url.searchParams.has("secret_token")) return true;
  if (host === soundCloudShortHost) return false;

  // SoundCloud also puts secret tokens after the track or playlist slug.
  try {
    const segments = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    return /^s-/i.test(segments[segments[1] === "sets" ? 3 : 2] ?? "");
  } catch {
    return true;
  }
}

export function publicMediaPreviewLink(url: URL): MediaPreviewLink | undefined {
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.port || url.username || url.password) return;

  if (youtubeHosts.has(url.hostname)) {
    const id = youtubeVideoId(url);
    if (id) return { provider: "youtube", url: new URL(`https://www.youtube.com/watch?v=${id}`) };
  }

  if (url.hostname === "open.spotify.com") {
    const path = spotifyPath.exec(url.pathname)?.[1];
    if (path) return { provider: "spotify", url: new URL(`https://open.spotify.com/${path}`) };
  }

  if (url.hostname === "music.apple.com") {
    const target = appleMusicPreviewUrl(url);
    if (target) return { provider: "apple-music", url: target };
  }

  if (soundCloudHosts.has(url.hostname) && !soundCloudLinkHasSecret(url)) {
    const path = soundCloudPath.exec(url.pathname)?.[1];
    if (path) return { provider: "soundcloud", url: new URL(`https://soundcloud.com/${path}`) };
  }

  if (url.hostname === soundCloudShortHost && !soundCloudLinkHasSecret(url)) {
    const id = soundCloudShortPath.exec(url.pathname)?.[1];
    if (id) return { provider: "soundcloud", url: new URL(`https://${soundCloudShortHost}/${id}`) };
  }

  const vimeoId = vimeoPaths.get(url.hostname)?.exec(url.pathname)?.[1];
  if (vimeoId && !url.searchParams.has("h")) {
    return { provider: "vimeo", url: new URL(`https://vimeo.com/${vimeoId}`) };
  }
}
