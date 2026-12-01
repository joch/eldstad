import type { SlackCard, SlackMessageContent, SlackPart, SlackSpan } from "@eldstad/protocol";
import { record, safeUrl, validText, webhookImage, webhookImageSummary, WebhookPayloadError } from "./webhook-payload.js";

function textValue(value: unknown, limit: number): string {
  if (value == null) return "";
  if (typeof value !== "string" || !validText(value, limit)) throw new WebhookPayloadError("invalid_payload");
  return value;
}

function list(value: unknown, limit: number): unknown[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > limit) throw new WebhookPayloadError("invalid_payload");
  return value;
}

const inlineToken = /\x60{3}(?<blockCode>[\s\S]+?)\x60{3}|\x60(?<code>[^\x60\r\n]+)\x60|\[(?<label>[^\[\]\r\n]+)\]\((?<url>[^\s()]+)\)|<(?<autolink>https?:\/\/[^<>\s]+)>|\*\*(?<bold>[^*\r\n]+)\*\*|~~(?<strike>[^~\r\n]+)~~|\*(?<italic>[^*\r\n]+)\*/gu;

function spans(text: string): SlackSpan[] {
  if (!text.trim()) return [];
  const parts: SlackSpan[] = [];
  let offset = 0;
  for (const match of text.matchAll(inlineToken)) {
    if (match.index > offset) parts.push({ type: "text", text: text.slice(offset, match.index) });
    const { blockCode, code, label, url, autolink, bold, strike, italic } = match.groups!;
    if (blockCode !== undefined || code !== undefined) parts.push({ type: "code", text: blockCode ?? code });
    else if (bold !== undefined) parts.push({ type: "bold", text: bold });
    else if (strike !== undefined) parts.push({ type: "strike", text: strike });
    else if (italic !== undefined) parts.push({ type: "italic", text: italic });
    else {
      const href = safeUrl(url ?? autolink);
      const text = label ?? autolink;
      parts.push(href ? { type: "link", text, href } : { type: "text", text });
    }
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parts.push({ type: "text", text: text.slice(offset) });
  return parts;
}

function plain(parts: SlackSpan[]): string {
  return parts.map((part) => part.text).join("").trim();
}

function linkedText(text: string, url: unknown): SlackSpan[] {
  const href = safeUrl(url);
  return [href ? { type: "link", text, href } : { type: "text", text }];
}

function embedCard(value: unknown, readText: typeof textValue): SlackCard {
  const embed = record(value);
  if (!embed) throw new WebhookPayloadError("invalid_payload");
  const parts: SlackPart[] = [];
  const author = record(embed.author);
  const name = readText(author?.name, 256);
  if (name.trim()) parts.push({ type: "context", text: linkedText(name, author?.url) });

  const title = readText(embed.title, 256);
  if (title.trim()) parts.push({ type: "heading", text: linkedText(title, embed.url) });
  const description = spans(readText(embed.description, 4096));
  if (plain(description)) parts.push({ type: "text", text: description });

  const fields = list(embed.fields, 25).map((item): SlackSpan[] => {
    const field = record(item);
    if (!field) throw new WebhookPayloadError("invalid_payload");
    const heading = readText(field.name, 256);
    const content = spans(readText(field.value, 1024));
    if (!heading.trim()) return content;
    return [{ type: "bold", text: heading + (content.length ? "\n" : "") }, ...content];
  }).filter((field) => plain(field));
  if (fields.length) parts.push({ type: "fields", fields });

  const imageField = record(embed.image);
  const image = webhookImage(imageField?.url, imageField?.description);
  if (image) parts.push({ type: "image", image });

  const footer = readText(record(embed.footer)?.text, 2048);
  if (footer.trim()) parts.push({ type: "context", text: [{ type: "text", text: footer }] });

  const thumbnailField = record(embed.thumbnail);
  const thumbnail = webhookImage(thumbnailField?.url, thumbnailField?.description);
  const card: SlackCard = { parts };
  if (thumbnail) card.thumbnail = thumbnail;
  const color = embed.color;
  if (typeof color === "number" && Number.isInteger(color) && color >= 0 && color <= 0xffffff) {
    card.color = "#" + color.toString(16).padStart(6, "0");
  }
  return card;
}

export function normalizeDiscordPayload(payload: unknown): { body: string; content: SlackMessageContent } {
  const message = record(payload);
  if (!message || message.thread_name != null) throw new WebhookPayloadError("invalid_payload");
  const text = spans(textValue(message.content, 2_000));
  let embedLength = 0;
  const cards = list(message.embeds, 10).map((embed) => embedCard(embed, (value, limit) => {
    const field = textValue(value, limit);
    embedLength += field.length;
    if (embedLength > 6_000) throw new WebhookPayloadError("invalid_payload");
    return field;
  })).filter((card) => card.parts.length > 0 || card.thumbnail);

  const body = plain(text) || cards.flatMap((card) => card.parts.flatMap((part) => {
    switch (part.type) {
      case "fields": return part.fields.map(plain);
      case "heading":
      case "text":
      case "context": return [plain(part.text)];
      default: return [];
    }
  })).filter(Boolean).join("\n") || webhookImageSummary(cards);
  if (!body) throw new WebhookPayloadError("no_text");
  return { body, content: { text, cards } };
}
