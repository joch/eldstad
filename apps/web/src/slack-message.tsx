import type { SlackMessageContent, SlackPart, SlackSpan } from "@eldstad/protocol";

function webUrl(href: string): string | undefined {
  try {
    const url = new URL(href);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // Render the text even when an imported link is unavailable.
  }
}

function SafeLink({ href, text, className }: { href: string; text: string; className?: string }) {
  const url = webUrl(href);
  return url ? <a className={className} href={url} target="_blank" rel="noopener noreferrer">{text}</a> : <span>{text}</span>;
}

function SlackText({ spans }: { spans: SlackSpan[] }) {
  return spans.map((span, index) => {
    switch (span.type) {
      case "link": return <SafeLink key={index} href={span.href} text={span.text} />;
      case "bold": return <strong key={index}>{span.text}</strong>;
      case "italic": return <em key={index}>{span.text}</em>;
      case "strike": return <s key={index}>{span.text}</s>;
      case "code": return <code key={index}>{span.text}</code>;
      default: return <span key={index}>{span.text}</span>;
    }
  });
}

function CardPart({ item }: { item: SlackPart }) {
  switch (item.type) {
    case "heading": return <h3><SlackText spans={item.text} /></h3>;
    case "text": return <p><SlackText spans={item.text} /></p>;
    case "context": return <p className="slack-context"><SlackText spans={item.text} /></p>;
    case "divider": return <hr />;
    case "link": return <SafeLink className="slack-action" href={item.href} text={item.label} />;
    case "fields": return <ul className="slack-fields">{item.fields.map((field, index) => <li key={index}><SlackText spans={field} /></li>)}</ul>;
  }
}

export function SlackMessage({ content, fallback }: { content: SlackMessageContent; fallback: string }) {
  if (!content.text.length && !content.cards.length) return <p className="message-text">{fallback}</p>;
  return (
    <div className="slack-message">
      {content.text.length > 0 && <p><SlackText spans={content.text} /></p>}
      {content.cards.map((card, index) => {
        const color = card.color && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(card.color) ? card.color : undefined;
        return <div key={index} className="slack-card" style={color ? { borderInlineStartColor: color } : undefined}>
          {card.parts.map((item, partIndex) => <CardPart key={partIndex} item={item} />)}
        </div>;
      })}
    </div>
  );
}
