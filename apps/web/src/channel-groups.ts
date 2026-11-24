export type ChannelGroup = {
  id: string;
  name: string;
  collapsed: boolean;
  channels: string[];
};

export type ChannelGroupUpdate = (update: (groups: ChannelGroup[]) => ChannelGroup[]) => void;

export const maxChannelGroupName = 60;
const validChannelKey = /^(channel|shared):[^:]{1,128}$/;

export function channelGroupKey(kind: "channel" | "shared", id: string): string {
  return `${kind}:${id}`;
}

export function groupedChannelKeys(groups: readonly ChannelGroup[]): Set<string> {
  return new Set(groups.flatMap((group) => group.channels));
}

export function parseChannelGroups(value: string | null): ChannelGroup[] {
  if (!value) return [];
  try {
    const data: unknown = JSON.parse(value);
    if (!Array.isArray(data)) return [];
    const groupIds = new Set<string>();
    const names = new Set<string>();
    const assigned = new Set<string>();
    const groups: ChannelGroup[] = [];
    for (const item of data) {
      if (!item || typeof item.id !== "string" || !item.id || item.id.length > 128 || groupIds.has(item.id)
        || typeof item.name !== "string") continue;
      const name = item.name.trim();
      const comparison = name.toLowerCase();
      if (!name || name.length > maxChannelGroupName || names.has(comparison)) continue;
      groupIds.add(item.id);
      names.add(comparison);
      const channels: string[] = [];
      if (Array.isArray(item.channels)) {
        for (const key of item.channels) {
          if (typeof key !== "string" || !validChannelKey.test(key) || assigned.has(key)) continue;
          assigned.add(key);
          channels.push(key);
        }
      }
      groups.push({ id: item.id, name, collapsed: item.collapsed === true, channels });
    }
    return groups;
  } catch {
    return [];
  }
}

export function setChannelGroup(groups: ChannelGroup[], key: string, groupId: string | undefined): ChannelGroup[] {
  if (groupId !== undefined && !groups.some(({ id }) => id === groupId)) return groups;
  return groups.map((group) => {
    const included = group.channels.includes(key);
    if (group.id === groupId) return included ? group : { ...group, channels: [...group.channels, key] };
    return included ? { ...group, channels: group.channels.filter((channelKey) => channelKey !== key) } : group;
  });
}
