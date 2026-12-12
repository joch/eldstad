import type { DefaultChannelMode } from "@eldstad/protocol";

export const channelNotificationOptions = [
  { id: "all", label: "All messages" },
  { id: "mentions", label: "Mentions only" },
  { id: "muted", label: "Muted" },
] as const satisfies readonly { id: DefaultChannelMode; label: string }[];

export const channelNotificationHints: Record<DefaultChannelMode, string> = {
  all: "Push notifications for new posts and replies, including webhook posts.",
  mentions: "Push notifications when someone mentions you or one of your roles.",
  muted: "Push is off. Activity and unread badges stay on.",
};

export function defaultNotificationHint(mode: DefaultChannelMode | null, followedThreads?: boolean) {
  if (mode) return channelNotificationHints[mode];
  return followedThreads ? "Personal and role mentions, plus replies in followed threads on the web." : "Personal and role mentions.";
}
