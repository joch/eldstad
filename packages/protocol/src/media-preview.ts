export type MediaPreviewLink = {
  provider: "youtube" | "spotify" | "vimeo";
  url: URL;
};

const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
const youtubeId = /^[\w-]{11}$/;
const spotifyPath = /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?((?:track|album|artist|playlist|show|episode)\/[A-Za-z\d]{22})\/?$/;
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

  const vimeoId = vimeoPaths.get(url.hostname)?.exec(url.pathname)?.[1];
  if (vimeoId && !url.searchParams.has("h")) {
    return { provider: "vimeo", url: new URL(`https://vimeo.com/${vimeoId}`) };
  }
}
