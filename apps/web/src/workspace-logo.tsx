import { useState } from "react";
import { workspaceLogoUrl } from "./api";

export function WorkspaceLogo({ logoId }: { logoId?: string }) {
  const [failedId, setFailedId] = useState<string>();
  if (!logoId || logoId === failedId) return <span className="brand-mark" aria-hidden="true" />;
  return <img key={logoId} className="workspace-logo-image" src={workspaceLogoUrl(logoId)} alt=""
    decoding="async" onError={() => setFailedId(logoId)} />;
}
