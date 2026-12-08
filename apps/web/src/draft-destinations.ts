import { useEffect, useState } from "react";
import type { ChatChannel, ChatChannelDirectory, FederationChannel } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import type { Draft } from "./composer-attachments";
import { parseDraftScope } from "./composer-draft-storage";
import type { SearchDraft } from "./search";

type ScopedDraft = SearchDraft & NonNullable<ReturnType<typeof parseDraftScope>>;

export function useDraftDestinations(drafts: Readonly<Record<string, Draft>>, directory: ChatChannelDirectory | undefined,
  sharedChannels: readonly FederationChannel[], includeUnlisted: boolean, onSessionExpired: () => void) {
  const local = new Map([...(directory?.channels ?? []), ...(directory?.directMessages ?? [])].map((room) => [room.id, room]));
  const archived = new Set(directory?.archivedChannels?.map(({ id }) => id));
  const shared = new Map(sharedChannels.map((room) => [room.id, room]));
  const scoped: ScopedDraft[] = [];
  for (const [key, draft] of Object.entries(drafts).reverse()) {
    const scope = parseDraftScope(key);
    const text = draft.title?.trim() || draft.text.trim();
    if (scope && (text || draft.attempt)) {
      scoped.push({ ...scope, key, label: "", text: text || "Attachment" });
    }
  }
  // The conversation directory deliberately omits DMs with no visible messages.
  const unlistedIds = directory && includeUnlisted ? [...new Set(scoped.filter(({ kind, channelId }) =>
    kind === "local" && !local.has(channelId) && !archived.has(channelId)).map(({ channelId }) => channelId))].sort().join(",")
    : "";
  const [unlisted, setUnlisted] = useState<{ ids: string; channels: ReadonlyMap<string, ChatChannel> }>();
  useEffect(() => {
    if (!unlistedIds) {
      setUnlisted(undefined);
      return;
    }
    const controller = new AbortController();
    void Promise.all(unlistedIds.split(",").map(async (id) => {
      try {
        const { channel } = await api.chatHistory(id, controller.signal);
        return channel.id === id && channel.direct ? [id, channel] as const : undefined;
      } catch (error) {
        if (!controller.signal.aborted && error instanceof ApiError && error.status === 401) onSessionExpired();
        return undefined;
      }
    })).then((results) => {
      if (!controller.signal.aborted) setUnlisted({ ids: unlistedIds, channels: new Map(results.filter((entry) => entry !== undefined)) });
    });
    return () => controller.abort();
  }, [unlistedIds, onSessionExpired]);

  const destinations = new Map<string, ScopedDraft>();
  for (const draft of scoped) {
    const { kind, channelId, threadId } = draft;
    const room = kind === "shared" ? shared.get(channelId)
      : local.get(channelId) ?? (!archived.has(channelId) && unlisted?.ids === unlistedIds && unlisted.channels.get(channelId));
    if (!room) continue;
    const name = "direct" in room && room.direct ? room.name : "#" + room.name;
    destinations.set(draft.key, { ...draft, label: threadId ? `Thread · ${name}` : name });
  }
  return { destinations, unlistedDirectMessages: unlisted && unlisted.ids === unlistedIds ? unlisted.channels : undefined };
}
