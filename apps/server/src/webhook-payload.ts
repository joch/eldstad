import type { SlackCard, SlackImage } from "@eldstad/protocol";

export class WebhookPayloadError extends Error {
  constructor(readonly code: "invalid_payload" | "no_text") {
    super(code);
  }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function validText(text: string, limit: number): boolean {
  // Webhook text is stored in PostgreSQL text and jsonb.
  return text.length <= limit && !/[\u0000\uD800-\uDFFF]/u.test(text);
}

export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url.href : undefined;
}

export function webhookImage(value: unknown, altText?: unknown): SlackImage | undefined {
  const url = safeUrl(value);
  if (!url) return undefined;
  const alt = typeof altText === "string" && validText(altText, 2_000) ? altText.trim() : "";
  return alt ? { url, alt } : { url };
}

export function webhookImageSummary(cards: SlackCard[]): string {
  const images = cards.flatMap((card) => [card.thumbnail, ...card.parts.map((part) => {
    if (part.type === "image") return part.image;
    if ("thumbnail" in part) return part.thumbnail;
  })]);
  return images.find((image) => image?.alt)?.alt ?? (images.some(Boolean) ? "Image" : "");
}
