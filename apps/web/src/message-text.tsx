import { Fragment, lazy, memo, Suspense, type ReactNode } from "react";
import type { MessageReference } from "@eldstad/protocol";
import { hasEmojiShortcode, replaceEmojiShortcodes } from "./emoji-shortcodes";
import { codeBlockSpans, inlineCodeSpans } from "./message-code";
import { inlineFormatSpans, unescapeLinkLabel } from "./message-format";
import { renderLinkedText, SafeLink } from "./safe-link";
import { useEmojiShortcodes } from "./use-emoji-shortcodes";

const AgentMarkdown = lazy(() => import("./agent-markdown"));

const displayText = (text: string) => text.replace(/\r\n?/g, "\n");

type RenderPlainText = (text: string) => ReactNode;

function renderReferences(body: string, start: number, end: number, references: MessageReference[] | undefined,
  onOpenChannel: ((id: string) => void) | undefined, renderPlainText: RenderPlainText) {
  if (!references?.length) return renderPlainText(body.slice(start, end));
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
    parts.push(<Fragment key={reference.start}>{renderPlainText(body.slice(cursor, reference.start))}{element}</Fragment>);
    cursor = reference.end;
  }
  return <>{parts}{renderPlainText(body.slice(cursor, end))}</>;
}

function renderFormatting(body: string, start: number, end: number, references: MessageReference[] | undefined,
  onOpenChannel: ((id: string) => void) | undefined, renderPlainText: RenderPlainText) {
  const code = inlineCodeSpans(body.slice(start, end)).filter((part) => part.kind === "code")
    .map((part) => ({ start: start + part.start, end: start + part.end }));
  return inlineFormatSpans(body, start, end, references, code).map(({ kind, start, end, href }) => {
    if (kind === "link" && href) return <SafeLink key={start} href={href} className="message-link"
      text={unescapeLinkLabel(body.slice(start, end))} />;
    const label = renderInlineCode(body, start, end, references, onOpenChannel, renderPlainText);
    if (kind === "bold") return <strong key={start}>{label}</strong>;
    if (kind === "italic") return <em key={start}>{label}</em>;
    if (kind === "strong-emphasis") return <strong key={start}><em>{label}</em></strong>;
    return <Fragment key={start}>{label}</Fragment>;
  });
}

function renderInlineCode(body: string, start: number, end: number, references: MessageReference[] | undefined,
  onOpenChannel: ((id: string) => void) | undefined, renderPlainText: RenderPlainText) {
  return inlineCodeSpans(body.slice(start, end)).map((part, index) => part.kind === "code"
    ? <code key={index}>{body.slice(start + part.start, start + part.end)}</code>
    : <Fragment key={index}>{renderReferences(body, start + part.start, start + part.end, references, onOpenChannel, renderPlainText)}</Fragment>);
}

export const MessageText = memo(function MessageText({ body, references, onOpenChannel, markdown = false, formatting = false }: {
  body: string; references?: MessageReference[]; onOpenChannel?: (id: string) => void; markdown?: boolean; formatting?: boolean;
}) {
  const shortcodes = useEmojiShortcodes(!markdown && hasEmojiShortcode(body));
  const renderPlainText: RenderPlainText = (text) => renderLinkedText(displayText(text), "message-link",
    shortcodes && ((part) => replaceEmojiShortcodes(part, shortcodes)));

  if (markdown) return <div className="message-text">
    <Suspense fallback={displayText(body)}><AgentMarkdown body={body} /></Suspense>
  </div>;

  return (
    <div className="message-text">
      {codeBlockSpans(body).map(({ kind, start, end }, index) => kind === "code"
        ? <pre className="message-code-block" tabIndex={0} aria-label="Code block" key={index}><code>{displayText(body.slice(start, end))}</code></pre>
        : <div className="message-copy" key={index}>
          {(formatting ? renderFormatting : renderInlineCode)(body, start, end, references, onOpenChannel, renderPlainText)}
        </div>)}
    </div>
  );
});
