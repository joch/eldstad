import { unescapeLinkLabel, webUrl } from "@eldstad/protocol";

type ChannelTopicLink = { start: number; end: number; label: string; href: string };

// Only recognize inline links, including escaped label brackets and parentheses in URLs.
const topicLink = /(?<![\\!])\[((?:\\[\\\[\]]|[^\\\[\]\r\n])+)\]\((?:<([^<>\s\\]+)>|((?:[^()<>\s\\]|\([^()<>\s\\]*\))+))\)/gu;

export function channelTopicLinks(text: string): ChannelTopicLink[] {
  const links: ChannelTopicLink[] = [];
  for (const match of text.matchAll(topicLink)) {
    const [markup, rawLabel, bracketedUrl, plainUrl] = match;
    const destination = bracketedUrl ?? plainUrl;
    const label = unescapeLinkLabel(rawLabel);
    if (!label.trim() || !/^https?:\/\//i.test(destination)) continue;
    const href = webUrl(destination);
    if (!href) continue;
    const start = match.index;
    links.push({ start, end: start + markup.length, label, href });
  }
  return links;
}
