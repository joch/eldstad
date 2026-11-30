import { webUrl } from "./message-format.js";

export const communityLinkLimit = 2048;

// Limit email links to a single address, without headers, URL escapes, or a fragment.
const contactAddress = /^mailto:[a-z0-9_+.-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

export function normalizeCommunityLink(input: string, allowEmail = false): string | undefined {
  const value = input.trim();
  if (value.length > communityLinkLimit || /[\s\p{Cc}\p{Cs}\\]/u.test(value)) return;
  if (allowEmail && value.length <= 261 && contactAddress.test(value)) return "mailto:" + value.slice(7);
  const normalized = /^https:\/\//i.test(value) ? webUrl(value) : undefined;
  return normalized && normalized.length <= communityLinkLimit ? normalized : undefined;
}
