import type { ChatMessage } from "@eldstad/protocol";
import type { ChatLink } from "./chat-navigation";

export function messageDestination(message: Pick<ChatMessage, "id" | "threadId">, inThread: boolean, sharedId?: string): ChatLink {
  const { id, threadId } = message;
  if (inThread && threadId === null) {
    return sharedId ? { kind: "shared", id: sharedId, threadId: id } : { kind: "threads", id };
  }
  if (!sharedId) return { kind: "messages", id };
  return threadId ? { kind: "shared", id: sharedId, threadId, messageId: id }
    : { kind: "shared", id: sharedId, messageId: id };
}

export async function copyLink(url: string, clipboard: Pick<Clipboard, "writeText"> | undefined, doc: Document) {
  try {
    if (clipboard) {
      await clipboard.writeText(url);
      return true;
    }
  } catch {
    // Some webviews expose the async API but reject the write.
  }

  // Supply plain text directly without selecting or replacing the user's draft.
  let supplied = false;
  function onCopy(event: ClipboardEvent) {
    event.preventDefault();
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", url);
    supplied = true;
  }
  doc.addEventListener("copy", onCopy);
  try {
    return doc.execCommand("copy") && supplied;
  } catch {
    return false;
  } finally {
    doc.removeEventListener("copy", onCopy);
  }
}
