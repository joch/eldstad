import { Fragment, memo } from "react";
import type { MessageReference } from "@eldstad/protocol";
import { codeBlockSpans, inlineCodeSpans } from "./message-code";
import { SafeLink } from "./safe-link";

const displayText = (text: string) => text.replace(/\r\n?/g, "\n");

function renderSources(text: string) {
  const parts = [];
  let cursor = 0;
  for (const match of text.matchAll(/\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()\[\]]+)/g)) {
    const [full, label, markdownUrl, bareUrl] = match;
    const url = markdownUrl ?? bareUrl.replace(/[.,!?;:]+$/, "");
    const end = match.index + (markdownUrl ? full.length : url.length);
    parts.push(<Fragment key={match.index}>{text.slice(cursor, match.index)}
      <SafeLink href={url} text={label ?? url} className="agent-source-link" /></Fragment>);
    cursor = end;
  }
  return <>{parts}{text.slice(cursor)}</>;
}

function renderReferences(body: string, start: number, end: number, references: MessageReference[] | undefined,
  onOpenChannel: ((id: string) => void) | undefined, linkSources: boolean) {
  function renderText(part: string) {
    const text = displayText(part);
    return linkSources ? renderSources(text) : text;
  }
  if (!references?.length) return renderText(body.slice(start, end));
  let cursor = start;
  const parts = [];
  for (const reference of references) {
    if (reference.start < cursor || reference.end > end || reference.end <= reference.start) continue;
    const label = body.slice(reference.start, reference.end);
    const element = reference.kind === "channel"
      ? <a className="message-reference" href={`/channels/${encodeURIComponent(reference.id)}`} onClick={(event) => {
        if (!onOpenChannel || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        onOpenChannel(reference.id);
      }}>{label}</a>
      : <span className="message-reference" data-reference-kind={reference.kind}>{label}</span>;
    parts.push(<Fragment key={reference.start}>{renderText(body.slice(cursor, reference.start))}{element}</Fragment>);
    cursor = reference.end;
  }
  return <>{parts}{renderText(body.slice(cursor, end))}</>;
}

export const MessageText = memo(function MessageText({ body, references, onOpenChannel, linkSources = false }: {
  body: string; references?: MessageReference[]; onOpenChannel?: (id: string) => void; linkSources?: boolean;
}) {
  return (
    <div className="message-text">
      {codeBlockSpans(body).map(({ kind, start, end }, index) => kind === "code"
        ? <pre className="message-code-block" tabIndex={0} aria-label="Code block" key={index}><code>{displayText(body.slice(start, end))}</code></pre>
        : <div className="message-copy" key={index}>
          {inlineCodeSpans(body.slice(start, end)).map((part, index) => part.kind === "code"
            ? <code key={index}>{body.slice(start + part.start, start + part.end)}</code>
            : <Fragment key={index}>{renderReferences(body, start + part.start, start + part.end, references, onOpenChannel, linkSources)}</Fragment>)}
        </div>)}
    </div>
  );
});
