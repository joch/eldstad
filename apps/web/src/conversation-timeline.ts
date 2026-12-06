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

export function distanceFromTimelineEnd(element: HTMLElement) {
  return element.scrollHeight - element.clientHeight - element.scrollTop;
}

export function observeTimelineViewport(element: HTMLElement, onChange: () => void) {
  let height = element.clientHeight;
  let atEnd = height > 0 && distanceFromTimelineEnd(element) <= 2;

  function onScroll() {
    // Layout can dispatch a scroll event before ResizeObserver delivers the new height.
    if (!height || element.clientHeight !== height) return;
    atEnd = distanceFromTimelineEnd(element) <= 2;
    onChange();
  }

  const observer = new ResizeObserver(() => {
    const nextHeight = element.clientHeight;
    if (nextHeight && nextHeight !== height) {
      if (atEnd) element.scrollTop = element.scrollHeight;
      atEnd = distanceFromTimelineEnd(element) <= 2;
    }
    height = nextHeight;
    onChange();
  });
  observer.observe(element);
  element.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    observer.disconnect();
    element.removeEventListener("scroll", onScroll);
  };
}
