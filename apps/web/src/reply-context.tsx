import type { ChatMessage } from "@eldstad/protocol";
import { ChatIcon } from "./chat-icons";

export function ReplyContext({ id, message, anchor }: { id: string; message: ChatMessage; anchor: string }) {
  const author = message.deleted ? undefined : message.author.name;
  const text = message.deleted ? undefined : (
    message.handoff?.summary || message.body.trim() || message.attachments?.map((attachment) => attachment.name).join(", ")
  )?.replace(/\s+/gu, " ").trim();
  const characters = text ? Array.from(text) : [];
  const preview = characters.length > 240 ? `${characters.slice(0, 239).join("").trimEnd()}…` : text;

  function showOriginal() {
    const original = document.getElementById(anchor);
    original?.focus({ preventScroll: true });
    original?.scrollIntoView({ block: "start" });
  }

  return <button type="button" className="composer-reply-context" onClick={showOriginal}
    aria-label={author ? `View original message by ${author}` : "View deleted original message"}>
    <ChatIcon name="reply" />
    <span className="composer-reply-context-content" id={id}>
      <strong>Replying to {author ? <bdi>{author}</bdi> : "a deleted message"}</strong>
      {preview && <span dir="auto">{preview}</span>}
    </span>
  </button>;
}
