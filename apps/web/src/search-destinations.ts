import type { ChatPerson } from "@eldstad/protocol";

export type SearchDestination = { unread?: boolean } & (
  | { kind: "channel" | "shared" | "group"; id: string; name: string; detail?: string; federated?: boolean; forum?: boolean }
  | (ChatPerson & { kind: "person"; conversationId?: string })
);

export function destinationKey({ kind, id }: SearchDestination) {
  return `${kind}:${id}`;
}

const SUGGESTION_LIMIT = 8;
const MATCH_LIMIT = 6;

export function normalizeSearchText(value: string) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase().replace(/[-_\s]+/gu, " ").trim();
}

function matchRank(target: SearchDestination, term: string) {
  const name = normalizeSearchText(target.name);
  if (name === term) return 0;
  if (name.startsWith(term)) return 1;
  if (name.split(" ").some((word) => word.startsWith(term))) return 2;
  if (name.includes(term)) return 3;
  if (term.split(" ").every((word) => name.includes(word))) return 4;
  if (target.kind !== "person" && target.detail && normalizeSearchText(target.detail).includes(term)) return 5;
  return Infinity;
}

export function findDestinations(
  targets: readonly SearchDestination[], people: readonly ChatPerson[], recentKeys: readonly string[], query: string, currentKey?: string,
): { label: string; entries: SearchDestination[] }[] {
  const directory = new Map(targets.map((target) => [destinationKey(target), target]));
  const text = query.trim();
  if (!text) {
    // Only suggest destinations that still exist in the visible directory.
    // Keep the current room searchable by name, but don't jump back to itself.
    const switching = currentKey && directory.size > 1;
    if (switching) directory.delete(currentKey);
    const groups = [];
    let remaining = SUGGESTION_LIMIT;
    function take(keys: Iterable<string>, limit = remaining) {
      const entries: SearchDestination[] = [];
      for (const key of keys) {
        if (entries.length >= limit) break;
        const target = directory.get(key);
        if (!target) continue;
        entries.push(target);
        directory.delete(key);
        remaining--;
      }
      return entries;
    }
    const previous = switching ? take(recentKeys, 1) : [];
    if (previous.length) groups.push({ label: "Switch back", entries: previous });
    const unread = take([...directory.values()].filter(target => target.unread).map(destinationKey), 3);
    if (unread.length) groups.push({ label: "Unread", entries: unread });
    groups.push({ label: "Recent", entries: take(recentKeys) });
    groups.push({ label: "Conversations", entries: take(directory.keys()) });
    return groups;
  }

  for (const person of people) {
    const target = { ...person, kind: "person" as const };
    const key = destinationKey(target);
    if (!directory.has(key)) directory.set(key, target);
  }
  const channelsOnly = text.startsWith("#");
  const peopleOnly = text.startsWith("@");
  const term = normalizeSearchText(channelsOnly || peopleOnly ? text.slice(1) : text);
  const matches = [...directory.values()]
    .filter(({ kind }) => (!channelsOnly || kind === "channel" || kind === "shared") && (!peopleOnly || kind === "person"))
    .map((target) => ({ target, rank: matchRank(target, term) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((left, right) => left.rank - right.rank || left.target.name.localeCompare(right.target.name))
    .slice(0, MATCH_LIMIT)
    .map(({ target }) => target);
  return [{ label: "Conversations and people", entries: matches }];
}
