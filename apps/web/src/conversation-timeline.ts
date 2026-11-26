import type { ChatAuthor, ChatMessage } from "@eldstad/protocol";

const messageGroupInterval = 5 * 60 * 1_000;

function isRegularHumanMessage({ author, deleted, handoff, slack, steeredAgent }: ChatMessage) {
  return !deleted && !handoff && !slack && !steeredAgent && !author.workspaceName && !author.guest
    && (author.kind === undefined || author.kind === "person");
}

export function continuesMessageGroup(previous: ChatMessage | undefined, message: ChatMessage) {
  if (!previous || previous.author.id !== message.author.id || previous.threadId !== message.threadId
    || !isRegularHumanMessage(previous) || !isRegularHumanMessage(message)) return false;
  const before = new Date(previous.createdAt);
  const after = new Date(message.createdAt);
  const elapsed = after.getTime() - before.getTime();
  return elapsed >= 0 && elapsed <= messageGroupInterval && before.toDateString() === after.toDateString();
}

export function threadReplyPreview(replies: ChatMessage[]) {
  const people: ChatAuthor[] = [];
  const seen = new Set<string>();
  let latest: string | undefined;
  for (let index = replies.length - 1; index >= 0 && people.length < 3; index--) {
    const { author, createdAt, deleted } = replies[index];
    if (deleted) continue;
    latest ??= createdAt;
    const key = JSON.stringify([author.workspaceName, author.kind ?? "person", author.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    people.push(author);
  }
  return { people, latest };
}
