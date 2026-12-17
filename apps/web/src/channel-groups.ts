export const maxChannelGroupName = 60;

export function channelGroupKey(kind: "channel" | "shared", id: string): string {
  return `${kind}:${id}`;
}

export function groupedChannelKeys(groups: readonly { channels: string[] }[]): Set<string> {
  return new Set(groups.flatMap((group) => group.channels));
}

export function visibleGroupChannelKeys(channels: readonly string[], rows: ReadonlyMap<string, { unread?: boolean }>, collapsed: boolean): string[] {
  return channels.filter((key) => {
    const row = rows.get(key);
    return row && (!collapsed || row.unread);
  });
}

export function parseCollapsedChannelGroupIds(value: string | null): Set<string> {
  if (!value) return new Set();
  try {
    const ids: unknown = JSON.parse(value);
    if (Array.isArray(ids)) {
      return new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 128));
    }
  } catch { /* Ignore preferences that cannot be decoded. */ }
  return new Set();
}

// Match the adjacent buttons: a moved group takes the target group's position.
export function moveChannelGroup(ids: readonly string[], sourceId: string, targetId: string): string[] | undefined {
  const from = ids.indexOf(sourceId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return;
  const ordered = [...ids];
  ordered.splice(from, 1);
  ordered.splice(to, 0, sourceId);
  return ordered;
}
