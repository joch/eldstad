import { useState } from "react";
import type { ChatAuthor } from "@eldstad/protocol";

const avatarIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function Avatar({ name, avatarId, own = false, kind }: {
  name: string; avatarId?: string; own?: boolean; kind?: ChatAuthor["kind"];
}) {
  const [failedId, setFailedId] = useState<string>();
  const variation = kind === "integration" ? " avatar-integration" : kind === "agent" ? ` avatar-agent${own ? " avatar-own" : ""}` : own ? " avatar-own" : "";
  const hasPhoto = kind !== "integration" && avatarId && avatarId !== failedId && avatarIdPattern.test(avatarId);
  return <span className={`avatar${variation}`} aria-hidden="true">
    <span data-initial={kind === "agent" ? "✳" : Array.from(name.trim())[0]?.toUpperCase()} />
    {hasPhoto && <img key={avatarId} className="avatar-photo" src={`/api/profile/avatars/${avatarId}`} alt=""
      decoding="async" onError={() => setFailedId(avatarId)} />}
  </span>;
}
