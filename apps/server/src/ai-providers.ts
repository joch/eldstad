import type { AiProvider, AiProviderKind } from "@eldstad/protocol";
import { parseBuiltInAgentUrl } from "./built-in-agent-http.js";

type ServerAiProvider = AiProvider & { apiKey: string | undefined };
export type AiProviderRegistry = Record<AiProviderKind, ServerAiProvider>;

function readProvider(kind: AiProviderKind, prefix: "OPENAI" | "OPPER", defaultUrl: string, env: NodeJS.ProcessEnv): ServerAiProvider {
  const variable = `${prefix}_BASE_URL`;
  const base = env[variable]?.trim() || defaultUrl;
  let baseUrl: string;
  try {
    const url = parseBuiltInAgentUrl(base);
    if (url.href.includes("?")) throw new Error();
    baseUrl = url.href.replace(/\/+$/, "");
  } catch {
    throw new Error(`${variable} must be a public HTTPS URL without credentials, a query, or a fragment.`);
  }
  const apiKey = env[`${prefix}_API_KEY`]?.trim() || undefined;
  return { kind, baseUrl, apiKey, configured: Boolean(apiKey) };
}

export function readAiProviders(env: NodeJS.ProcessEnv): AiProviderRegistry {
  return {
    openai: readProvider("openai", "OPENAI", "https://api.openai.com/v1", env),
    opper: readProvider("opper", "OPPER", "https://api.opper.ai/v3/compat", env),
  };
}

export function describeAiProviders(providers: AiProviderRegistry): AiProvider[] {
  return Object.values(providers).map(({ kind, baseUrl, configured }) => ({ kind, baseUrl, configured }));
}
