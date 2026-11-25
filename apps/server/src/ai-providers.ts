import type { AiProvider, AiProviderKind } from "@eldstad/protocol";
import { z } from "zod";
import { parseBuiltInAgentUrl, publicAgentFetch } from "./built-in-agent-http.js";

type ServerAiProvider = AiProvider & { apiKey: string | undefined };
export type AiProviderRegistry = Record<AiProviderKind, ServerAiProvider>;
const modelCatalog = z.object({ data: z.array(z.unknown()) });
const modelEntry = z.object({ id: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/) });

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

export async function listAiProviderModels(
  { baseUrl, apiKey }: { baseUrl: string; apiKey: string }, signal: AbortSignal, transport?: typeof fetch,
): Promise<string[]> {
  const endpoint = new URL(`${baseUrl}/models`);
  const fetchCatalog = publicAgentFetch({
    authorize: async () => {}, endpoint, maxBytes: 8 * 1024 * 1024, timeout: 12_000, signal, transport,
  });
  const response = await fetchCatalog(endpoint, {
    headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("The provider did not return a model catalog.");
  }
  const { data } = modelCatalog.parse(await response.json());
  const ids = new Set<string>();
  for (const entry of data) {
    const model = modelEntry.safeParse(entry);
    if (model.success) ids.add(model.data.id);
  }
  return [...ids].sort();
}
