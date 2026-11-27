import { codeBlockSpans, inlineCodeSpans } from "./message-code.js";
import { inlineFormatSpans, webUrl } from "./message-format.js";

const bareUrl = /(?<![\p{L}\p{N}_/])https?:\/\/[^\s<>"'\x60]+/giu;
const closingDelimiters: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function linkEnd(text: string) {
  const openings = new Map<string, number>();
  const unmatched = new Set<number>();
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if ("([{".includes(character)) {
      openings.set(character, (openings.get(character) ?? 0) + 1);
    } else if (closingDelimiters[character]) {
      const opener = closingDelimiters[character];
      const count = openings.get(opener) ?? 0;
      if (count) openings.set(opener, count - 1);
      else unmatched.add(index);
    }
  }

  let end = text.length;
  while (end && (unmatched.has(end - 1) || ".,!?;:".includes(text[end - 1]!))) end--;
  return end;
}

export function httpLinkSpans(text: string) {
  return Array.from(text.matchAll(bareUrl)).flatMap(({ 0: match, index: start }) => {
    const length = linkEnd(match);
    const url = webUrl(match.slice(0, length));
    return url ? [{ start, end: start + length, url }] : [];
  });
}

export function firstPreviewLink(body: string, eligible: (url: string) => boolean = () => true): string | undefined {
  const canPreview = (href: string) => {
    const url = new URL(href);
    return href.length <= 2048 && !url.port && !href.split("#", 1)[0]?.includes("?") && eligible(href);
  };
  for (const block of codeBlockSpans(body)) {
    if (block.kind === "code") continue;
    const code = inlineCodeSpans(body.slice(block.start, block.end))
      .filter((span) => span.kind === "code")
      .map((span) => ({ start: block.start + span.start, end: block.start + span.end }));
    for (const span of inlineFormatSpans(body, block.start, block.end, [], code)) {
      if (span.href) {
        if (canPreview(span.href)) return span.href;
        continue;
      }
      const part = body.slice(span.start, span.end);
      for (const segment of inlineCodeSpans(part)) {
        if (segment.kind === "code") continue;
        const link = httpLinkSpans(part.slice(segment.start, segment.end)).find(({ url }) => canPreview(url));
        if (link) return link.url;
      }
    }
  }
}
