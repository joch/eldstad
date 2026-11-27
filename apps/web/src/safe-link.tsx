import type { ReactNode } from "react";
import { webUrl } from "./message-format";

export function SafeLink({ href, text, className }: { href: string; text: ReactNode; className?: string }) {
  const url = webUrl(href);
  return url ? <a className={className} href={url} target="_blank" rel="noopener noreferrer">{text}</a> : <span>{text}</span>;
}
