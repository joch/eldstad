import type { SlackCard, SlackMessageContent, SlackPart, SlackSpan } from "@eldstad/protocol";

type RecordValue = Record<string, unknown>;
type PayloadErrorCode = "invalid_payload" | "no_text";

const MAX_TEXT_LENGTH = 8_000;
const MAX_RICH_TEXT_LENGTH = 16_000;
const MAX_ATTACHMENTS = 20;
const MAX_BLOCKS = 50;
const MAX_FIELDS = 10;
const MAX_ACTIONS = 25;
const MAX_SPANS = 512;

export class SlackPayloadError extends Error {
  constructor(readonly code: PayloadErrorCode) {
    super(code);
    this.name = "SlackPayloadError";
  }
}

function record(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as RecordValue
    : undefined;
}

function members(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value)) return [];
  if (value.length > limit) throw new SlackPayloadError("invalid_payload");
  return value;
}

function sourceText(value: unknown): string {
  if (typeof value !== "string") return "";
  // These strings are stored in PostgreSQL text and jsonb.
  if (value.length > MAX_TEXT_LENGTH || /[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw new SlackPayloadError("invalid_payload");
  }
  return value;
}

const entities = { "&amp;": "&", "&lt;": "<", "&gt;": ">" } as const;

function decodeText(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/g, (entity) => entities[entity as keyof typeof entities]);
}

function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url.href : undefined;
}

function angleSpan(value: string): SlackSpan {
  const separator = value.indexOf("|");
  const target = separator < 0 ? value : value.slice(0, separator);
  const label = separator < 0 ? "" : decodeText(value.slice(separator + 1));
  const href = safeUrl(decodeText(target));
  if (href) return { type: "link", text: label || decodeText(target), href };

  const reference = /^([@#])([A-Z0-9]+)$/i.exec(target);
  if (reference) {
    const [, prefix, identifier] = reference;
    return { type: "text", text: label.startsWith(prefix) ? label : prefix + (label || identifier) };
  }
  if (/^!(?:here|channel|everyone)$/.test(target)) {
    return { type: "text", text: "@" + target.slice(1) };
  }
  if (target.startsWith("!subteam^")) {
    return { type: "text", text: label.startsWith("@") ? label : "@" + (label || target.slice("!subteam^".length)) };
  }
  if (target.startsWith("!date^") && label) return { type: "text", text: label };
  return { type: "text", text: "<" + decodeText(value) + ">" };
}

// Match each supported, single-layer Slack token before decoding escaped angle brackets.
const inlineToken = /\x60{3}(?<blockCode>[\s\S]+?)\x60{3}|\x60(?<inlineCode>[^\x60\r\n]+)\x60|<(?<angle>[^<>\r\n]+)>|(?<![\p{L}\p{N}])(?:\*(?<bold>[^*\r\n]+)\*|_(?<italic>[^_\r\n]+)_|~(?<strike>[^~\r\n]+)~)(?![\p{L}\p{N}])/gu;

function appendSpan(spans: SlackSpan[], span: SlackSpan): void {
  const previous = spans.at(-1);
  if (span.type === "text" && previous?.type === "text") {
    previous.text += span.text;
  } else {
    if (spans.length >= MAX_SPANS) throw new SlackPayloadError("invalid_payload");
    spans.push(span);
  }
}

function readSpans(value: unknown, mrkdwn = true): SlackSpan[] {
  const text = sourceText(value);
  if (!text.trim()) return [];
  if (!mrkdwn) return [{ type: "text", text: decodeText(text) }];

  const spans: SlackSpan[] = [];
  let offset = 0;
  for (const match of text.matchAll(inlineToken)) {
    const groups = match.groups!;
    if (match.index > offset) appendSpan(spans, { type: "text", text: decodeText(text.slice(offset, match.index)) });
    const code = groups.blockCode ?? groups.inlineCode;
    if (code !== undefined) appendSpan(spans, { type: "code", text: decodeText(code) });
    else if (groups.angle !== undefined) appendSpan(spans, angleSpan(groups.angle));
    else {
      const style = groups.bold !== undefined ? "bold" : groups.italic !== undefined ? "italic" : "strike";
      appendSpan(spans, { type: style, text: decodeText(groups[style]) });
    }
    offset = match.index + match[0].length;
  }
  if (offset < text.length) appendSpan(spans, { type: "text", text: decodeText(text.slice(offset)) });
  return spans;
}

function plainText(spans: SlackSpan[]): string {
  return spans.map((span) => span.text).join("").trim();
}

function textObject(value: unknown): SlackSpan[] {
  const object = record(value);
  if (!object || (object.type !== "mrkdwn" && object.type !== "plain_text")) return [];
  return readSpans(object.text, object.type === "mrkdwn");
}

function addText(parts: SlackPart[], type: "heading" | "text" | "context", text: SlackSpan[]): void {
  if (plainText(text)) parts.push({ type, text });
}

function addFields(parts: SlackPart[], fields: SlackSpan[][]): void {
  const nonempty = fields.filter((field) => plainText(field));
  if (nonempty.length > 0) parts.push({ type: "fields", fields: nonempty });
}

function appendButton(parts: SlackPart[], value: unknown): void {
  const button = record(value);
  if (button?.type !== "button") return;
  const href = safeUrl(decodeText(sourceText(button.url)));
  const label = (typeof button.text === "string" ? decodeText(sourceText(button.text)) : plainText(textObject(button.text))).trim();
  if (href && label) parts.push({ type: "link", label, href });
}

function blockParts(value: unknown): SlackPart[] {
  const parts: SlackPart[] = [];
  for (const item of members(value, MAX_BLOCKS)) {
    const block = record(item);
    switch (block?.type) {
      case "header":
        addText(parts, "heading", textObject(block.text));
        break;
      case "section":
        addText(parts, "text", textObject(block.text));
        addFields(parts, members(block.fields, MAX_FIELDS).map(textObject));
        appendButton(parts, block.accessory);
        break;
      case "context": {
        const spans: SlackSpan[] = [];
        for (const element of members(block.elements, MAX_FIELDS)) {
          const text = textObject(element);
          if (!plainText(text)) continue;
          if (spans.length > 0) appendSpan(spans, { type: "text", text: " · " });
          for (const span of text) appendSpan(spans, span);
        }
        addText(parts, "context", spans);
        break;
      }
      case "divider":
        parts.push({ type: "divider" });
        break;
      case "actions":
        for (const button of members(block.elements, MAX_ACTIONS)) appendButton(parts, button);
        break;
    }
  }
  return parts.some((part) => part.type !== "divider") ? parts : [];
}

const namedColors: Record<string, string> = { good: "#2eb886", warning: "#dfa100", danger: "#a30200" };

function attachmentColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (Object.hasOwn(namedColors, value)) return namedColors[value];
  return /^#[a-f0-9]{6}$/i.test(value) ? value : undefined;
}

function attachmentCard(attachment: RecordValue): SlackCard | undefined {
  const parts: SlackPart[] = [];
  const formatted = new Set(members(attachment.mrkdwn_in, MAX_FIELDS));
  addText(parts, "text", readSpans(attachment.pretext, formatted.has("pretext")));
  const title = plainText(readSpans(attachment.title, false));
  const titleLink = safeUrl(decodeText(sourceText(attachment.title_link)));
  if (title) addText(parts, "heading", [titleLink ? { type: "link", text: title, href: titleLink } : { type: "text", text: title }]);
  addText(parts, "text", readSpans(attachment.text, formatted.has("text")));
  addFields(parts, members(attachment.fields, MAX_FIELDS).map((item) => {
    const field = record(item);
    if (!field) return [];
    const heading = plainText(readSpans(field.title, false));
    const text = readSpans(field.value, formatted.has("fields"));
    return heading ? [{ type: "bold", text: heading + (text.length > 0 ? "\n" : "") }, ...text] : text;
  }));
  parts.push(...blockParts(attachment.blocks));
  for (const action of members(attachment.actions, MAX_ACTIONS)) appendButton(parts, action);
  addText(parts, "context", readSpans(attachment.footer, false));

  if (parts.length === 0) addText(parts, "text", readSpans(attachment.fallback, false));
  if (parts.length === 0) return undefined;
  const color = attachmentColor(attachment.color);
  return { parts, ...(color ? { color } : {}) };
}

function describeCard(card: SlackCard): string {
  return card.parts.flatMap((part) => {
    switch (part.type) {
      case "divider": return [];
      case "link": return [part.label];
      case "fields": return part.fields.map(plainText);
      default: return [plainText(part.text)];
    }
  }).join("\n");
}

export function normalizeSlackPayload(payload: unknown): { body: string; content: SlackMessageContent } {
  const message = record(payload);
  if (!message || message.thread_ts !== undefined) throw new SlackPayloadError("invalid_payload");

  const text = readSpans(message.text, message.mrkdwn !== false);
  const blocks = blockParts(message.blocks);
  const cards: SlackCard[] = blocks.length ? [{ parts: blocks }] : [];
  const summaries = cards.map(describeCard);
  for (const item of members(message.attachments, MAX_ATTACHMENTS)) {
    const attachment = record(item);
    if (!attachment) continue;
    const card = attachmentCard(attachment);
    if (!card) continue;
    cards.push(card);
    summaries.push(plainText(readSpans(attachment.fallback, false)) || describeCard(card));
  }

  const body = plainText(text) || summaries.join("\n").trim();
  if (!body) throw new SlackPayloadError("no_text");
  if (body.length > MAX_TEXT_LENGTH || cards.map(describeCard).join("\n").length > MAX_RICH_TEXT_LENGTH) {
    throw new SlackPayloadError("invalid_payload");
  }
  return { body, content: { text: blocks.length ? [] : text, cards } };
}
