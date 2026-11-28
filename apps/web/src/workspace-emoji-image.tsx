import { workspaceEmojiUrl } from "./api";

export function workspaceEmojiLabel(name: string) {
  return `:${name}:`;
}

export function WorkspaceEmojiImage({ id }: { id: string }) {
  return <img className="workspace-emoji-image" src={workspaceEmojiUrl(id)} width={20} height={20}
    alt="" loading="lazy" decoding="async" />;
}
