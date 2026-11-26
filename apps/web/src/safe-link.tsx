import type { ReactNode } from "react";

function webUrl(href: string): string | undefined {
  try {
    const url = new URL(href);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // Render the label when an imported link is unavailable.
  }
}

export function SafeLink({ href, text, className }: { href: string; text: ReactNode; className?: string }) {
  const url = webUrl(href);
  return url ? <a className={className} href={url} target="_blank" rel="noopener noreferrer">{text}</a> : <span>{text}</span>;
}
