import type { ChatSearchFilters } from "@eldstad/protocol";

export type SearchDate = "" | "this-week" | "last-week";
export type SearchFilters = { channelId: string; authorId: string; date: SearchDate; hasFile: boolean };
export const emptySearchFilters: SearchFilters = { channelId: "", authorId: "", date: "", hasFile: false };
export const searchDateOptions: readonly { id: SearchDate; label: string }[] = [
  { id: "", label: "Any time" },
  { id: "this-week", label: "This week" },
  { id: "last-week", label: "Last week" },
];

export function searchRequestFilters({ channelId, authorId, date, hasFile }: SearchFilters, now = new Date()): ChatSearchFilters {
  const request: ChatSearchFilters = {
    ...(channelId && { channelId }),
    ...(authorId && { authorId }),
    ...(hasFile && { hasFile }),
  };
  if (date) {
    const daysSinceMonday = (now.getDay() + 6) % 7;
    const startDay = now.getDate() - daysSinceMonday - (date === "last-week" ? 7 : 0);
    // Local calendar boundaries stay at midnight when a week crosses a daylight saving transition.
    request.since = new Date(now.getFullYear(), now.getMonth(), startDay).toISOString();
    request.until = new Date(now.getFullYear(), now.getMonth(), startDay + 7).toISOString();
  }
  return request;
}
