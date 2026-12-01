import { useState } from "react";
import type { SlackImage, SlackMessageContent, SlackPart, SlackSpan } from "@eldstad/protocol";
import { webUrl } from "./message-format";
import { renderLinkedText, SafeLink } from "./safe-link";

function SlackText({ spans }: { spans: SlackSpan[] }) {
  return spans.map((span, index) => {
    switch (span.type) {
      case "link": return <SafeLink key={index} href={span.href} text={span.text} />;
      case "bold": return <strong key={index}>{renderLinkedText(span.text)}</strong>;
      case "italic": return <em key={index}>{renderLinkedText(span.text)}</em>;
      case "strike": return <s key={index}>{renderLinkedText(span.text)}</s>;
      case "code": return <code key={index}>{span.text}</code>;
      case "text": return <span key={index}>{renderLinkedText(span.text)}</span>;
    }
  });
}

function CardImage({ image, size, hideFailure = false }: {
  image: SlackImage; size: "full" | "thumbnail" | "compact"; hideFailure?: boolean;
}) {
  const url = webUrl(image.url);
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!url || url === failedUrl) {
    return hideFailure ? null : <span className="slack-context">
      {image.alt ? `${image.alt} (image unavailable)` : "Image unavailable"}
    </span>;
  }
  return <img className={`slack-image slack-image-${size}`} src={url} alt={image.alt ?? (hideFailure ? "" : "Webhook image")}
    loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedUrl(url)} />;
}

function CardPartContent({ item }: { item: SlackPart }) {
  switch (item.type) {
    case "heading": return <h3><SlackText spans={item.text} /></h3>;
    case "text": return <p><SlackText spans={item.text} /></p>;
    case "context": return <p className="slack-context"><SlackText spans={item.text} /></p>;
    case "divider": return <hr />;
    case "link": return <SafeLink className="slack-action" href={item.href} text={item.label} />;
    case "fields": return <ul className="slack-fields">{item.fields.map((field, index) => <li key={index}><SlackText spans={field} /></li>)}</ul>;
    case "image": return <CardImage image={item.image} size={item.compact ? "compact" : "full"} />;
  }
}

function CardPart({ item }: { item: SlackPart }) {
  const content = <CardPartContent item={item} />;
  return "thumbnail" in item && item.thumbnail ? <div className="slack-image-row">
    {content}<CardImage image={item.thumbnail} size="thumbnail" hideFailure />
  </div> : content;
}

export function SlackMessage({ content, fallback }: { content: SlackMessageContent; fallback: string }) {
  if (!content.text.length && !content.cards.length) return <p className="message-text">{renderLinkedText(fallback, "message-link")}</p>;
  return (
    <div className="slack-message">
      {content.text.length > 0 && <p><SlackText spans={content.text} /></p>}
      {content.cards.map((card, index) => {
        const color = card.color && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(card.color) ? card.color : undefined;
        const parts = card.parts.map((item, partIndex) => <CardPart key={partIndex} item={item} />);
        const firstBodyPart = card.thumbnail
          ? card.parts.findIndex(({ type }) => type !== "context" && type !== "heading" && type !== "text")
          : -1;
        const introLength = firstBodyPart < 0 ? parts.length : firstBodyPart;
        return <div key={index} className="slack-card" style={color ? { borderInlineStartColor: color } : undefined}>
          {card.thumbnail ? <>
            <div className="slack-image-row">
              <div className="slack-card-intro">{parts.slice(0, introLength)}</div>
              <CardImage image={card.thumbnail} size="thumbnail" hideFailure={parts.length > 0} />
            </div>
            {parts.slice(introLength)}
          </> : parts}
        </div>;
      })}
    </div>
  );
}
