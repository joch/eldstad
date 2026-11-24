import { Fragment, memo } from "react";
import type { MessageReference } from "@eldstad/protocol";
import { codeBlockSpans, inlineCodeSpans } from "./message-code";

const displayText = (text: string) => text.replace(/\r\n?/g, "\n");

function renderReferences(body: string, start: number, end: number, references: MessageReference[] | undefined,
  onOpenChannel: ((id: string) => void) | undefined) {
  if (!references?.length) return displayText(body.slice(start, end));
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
    parts.push(<Fragment key={reference.start}>{displayText(body.slice(cursor, reference.start))}{element}</Fragment>);
    cursor = reference.end;
  }
  return <>{parts}{displayText(body.slice(cursor, end))}</>;
}

export const MessageText = memo(function MessageText({ body, references, onOpenChannel }: {
  body: string; references?: MessageReference[]; onOpenChannel?: (id: string) => void;
}) {
  return (
    <div className="message-text">
      {codeBlockSpans(body).map(({ kind, start, end }, index) => kind === "code"
        ? <pre className="message-code-block" tabIndex={0} aria-label="Code block" key={index}><code>{displayText(body.slice(start, end))}</code></pre>
        : <div className="message-copy" key={index}>
          {inlineCodeSpans(body.slice(start, end)).map((part, index) => part.kind === "code"
            ? <code key={index}>{body.slice(start + part.start, start + part.end)}</code>
            : <Fragment key={index}>{renderReferences(body, start + part.start, start + part.end, references, onOpenChannel)}</Fragment>)}
        </div>)}
    </div>
  );
});
