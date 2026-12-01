import { Fragment, type ReactNode } from "react";
import { httpLinkSpans } from "@eldstad/protocol";
import { webUrl } from "./message-format";

export function SafeLink({ href, text, className }: { href: string; text: ReactNode; className?: string }) {
  const url = webUrl(href);
  return url ? <a className={className} href={url} target="_blank" rel="noopener noreferrer">{text}</a> : <span>{text}</span>;
}

export function renderLinkedText(text: string, className?: string): ReactNode {
  const links = httpLinkSpans(text);
  if (!links.length) return text;

  let cursor = 0;
  const parts = links.map(({ start, end, url }) => {
    const prefix = text.slice(cursor, start);
    cursor = end;
    return <Fragment key={start}>{prefix}<SafeLink href={url} className={className} text={text.slice(start, end)} /></Fragment>;
  });
  return <>{parts}{text.slice(cursor)}</>;
}
