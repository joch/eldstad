import { createHash } from "node:crypto";
import { maxBuiltInAgentConnectors } from "@eldstad/protocol";
import { z } from "zod";
import { parseBuiltInAgentUrl } from "./built-in-agent-http.js";
import { connectorToolName } from "./built-in-agent-tools.js";
import { RequestError } from "./store.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
export const connectorUrl = z.string().trim().min(1).max(2048);
export const connectorConnectionInput = z.strictObject({
  url: connectorUrl,
  token: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),
  auth: z.enum(["none", "bearer", "oauth"]).optional(),
  oauthFlowId: uuid.optional(),
});

export function validConnectorAuth({ token, auth, oauthFlowId }: z.infer<typeof connectorConnectionInput>) {
  return (!token || auth === "bearer" || auth === undefined) && (!oauthFlowId || auth === "oauth");
}

export const connectorConfigInput = z.array(connectorConnectionInput.extend({
  tools: z.array(z.string().regex(connectorToolName)).max(12).default([]),
}).refine(validConnectorAuth)).max(maxBuiltInAgentConnectors);

export const oauthStatusParams = z.object({ flowId: uuid });
export const oauthCallbackInput = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),
  iss: z.string().max(2048).optional(),
  error: z.string().max(256).optional(),
});

export function connectorEndpoint(input: string): string {
  try {
    const url = parseBuiltInAgentUrl(input);
    if (url.search || url.hash) throw new Error();
    return url.href;
  } catch {
    throw new RequestError(400, "Enter a public HTTPS URL without credentials, a query, or a fragment.");
  }
}

export function oauthStateDigest(state: string) {
  return createHash("sha256").update(state).digest("hex");
}
