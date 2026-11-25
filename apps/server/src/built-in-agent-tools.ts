import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { tool, type Tool } from "@openai/agents";
import { Parser } from "htmlparser2";
import { z } from "zod";
import { parseBuiltInAgentUrl, publicAgentFetch } from "./built-in-agent-http.js";

export type BuiltInAgentConnector = { url: string; token?: string; tools: string[] };
type ToolAccess = { authorize: () => Promise<void>; signal: AbortSignal; transport?: typeof fetch };

const toolTimeout = 10_000;
const outputLimit = 8_000;
const ignoredTags = new Set(["head", "script", "style", "template", "noscript", "nav", "footer", "form", "svg", "iframe"]);
const searchEndpoint = new URL("https://api.opper.ai/v3/tools/web/search");
const searchResults = z.object({ results: z.array(z.object({ url: z.string(), title: z.string(), snippet: z.string() })) });

export function builtInAgentWebSearchAvailable(): boolean {
  return Boolean(process.env.OPPER_WEB_SEARCH_API_KEY?.trim());
}

function readableText(html: string): string {
  let ignored = 0;
  let text = "";
  const parser = new Parser({
    onopentag(name) {
      if (ignoredTags.has(name)) ignored++;
      if (!ignored && text.length < outputLimit && /^(?:p|br|li|div|h[1-6])$/.test(name)) text += " ";
    },
    onclosetag(name) {
      if (ignoredTags.has(name)) ignored--;
    },
    ontext(value) {
      if (!ignored && text.length < outputLimit) text += value.slice(0, outputLimit - text.length);
    },
  });
  parser.end(html);
  return text.replace(/\s+/g, " ").trim();
}

function candidateUrl(value: string): string | undefined {
  try {
    return parseBuiltInAgentUrl(value).href;
  } catch {
    return undefined;
  }
}

async function readPublicPage(address: string, fetchPage: typeof fetch): Promise<{ url: string; text: string }> {
  let url = parseBuiltInAgentUrl(address);
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetchPage(url, { headers: { accept: "text/html, text/plain;q=0.9" } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) break;
      url = parseBuiltInAgentUrl(new URL(location, url).href);
      continue;
    }
    const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok || (contentType !== "text/html" && contentType !== "text/plain")) {
      await response.body?.cancel();
      throw new Error("The page was unavailable or had an unsupported format.");
    }
    const content = await response.text();
    return { url: url.href, text: contentType === "text/html" ? readableText(content) : content.slice(0, outputLimit).trim() };
  }
  throw new Error("The page redirected too many times.");
}

export function agentWebTools(input: string, access: ToolAccess): Tool[] {
  const addresses = new Set<string>();
  for (const match of input.matchAll(/https:\/\/[^\s<>"()[\]]+/g)) {
    const url = candidateUrl(match[0].replace(/[.,!?]+$/, ""));
    if (url) addresses.add(url);
  }
  const pageFetch = publicAgentFetch({ ...access, timeout: toolTimeout, maxBytes: 512 * 1024 });
  const tools: Tool[] = [tool({
    name: "read_public_page",
    description: "Read an HTTPS page linked in the conversation or returned by public web search. Cite its URL if you use it.",
    parameters: z.object({ url: z.string().max(2_000) }),
    execute: async ({ url }) => {
      const address = candidateUrl(url);
      if (!address || !addresses.has(address)) return "Choose a page linked in the conversation or returned by public web search.";
      return readPublicPage(address, pageFetch);
    },
  })];
  const key = process.env.OPPER_WEB_SEARCH_API_KEY?.trim();
  if (key) {
    const searchFetch = publicAgentFetch({ ...access, endpoint: searchEndpoint, timeout: toolTimeout, maxBytes: 64 * 1024 });
    tools.push(tool({
      name: "search_public_web",
      description: "Find public web sources. Use public search terms only and omit private details from the conversation.",
      parameters: z.object({ query: z.string().min(1).max(220) }),
      execute: async ({ query }) => {
        const response = await searchFetch(searchEndpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ query, max_results: 5, search_context_size: "very_low" }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Public web search was unavailable.");
        }
        const { results } = searchResults.parse(await response.json());
        return results.slice(0, 5).flatMap(({ url, title, snippet }) => {
          const address = candidateUrl(url);
          if (!address || address.length > 2_000) return [];
          addresses.add(address);
          return [{ url: address, title: title.slice(0, 160), snippet: snippet.slice(0, 1_000) }];
        });
      },
    }));
  }
  return tools;
}

export async function openBuiltInAgentConnector(config: BuiltInAgentConnector, access: ToolAccess): Promise<{ tools: Tool[]; close: () => Promise<void> }> {
  const endpoint = parseBuiltInAgentUrl(config.url);
  const fetchConnector = publicAgentFetch({ ...access, endpoint, timeout: toolTimeout, maxBytes: 256 * 1024 });
  const fetchDisconnect = publicAgentFetch({ ...access, endpoint, timeout: 1_000, maxBytes: 2_048 });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (input, options) => (options?.method === "DELETE" ? fetchDisconnect : fetchConnector)(input, options),
    requestInit: { redirect: "error", headers: config.token ? { authorization: `Bearer ${config.token}` } : undefined },
  });
  const client = new Client({ name: "Eldstad", version: "0.1.0" }, { listMaxPages: 3 });
  const close = async () => {
    if (!access.signal.aborted) await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect(transport, { timeout: toolTimeout, signal: access.signal });
    const listed = await client.listTools(undefined, { timeout: toolTimeout, signal: access.signal });
    const tools: Tool[] = config.tools.map((name, index) => {
      const allowed = listed.tools.filter((entry) => entry.name === name);
      const [entry] = allowed;
      if (allowed.length !== 1 || !entry.annotations?.readOnlyHint || entry.annotations.destructiveHint === true) {
        throw new Error("A selected connector tool was unavailable or no longer marked read-only.");
      }
      const parameters = {
        ...entry.inputSchema,
        properties: (entry.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>,
        required: entry.inputSchema.required ?? [],
        additionalProperties: true as const,
      };
      return tool<typeof parameters>({
        name: `connector_${index + 1}`,
        description: `Read-only connector tool ${entry.name}. ${entry.description ?? ""}`.slice(0, 600),
        parameters,
        strict: false,
        execute: async (args) => {
          const argumentsObject = z.record(z.string(), z.unknown()).parse(args);
          const result = await client.callTool({ name, arguments: argumentsObject }, { timeout: toolTimeout, signal: access.signal });
          if (result.isError) return "The connector could not complete that lookup.";
          const resultData = result.structuredContent ?? result.content.flatMap((item) => item.type === "text" ? [item.text] : []);
          return JSON.stringify(resultData).slice(0, outputLimit);
        },
      });
    });
    return { tools, close };
  } catch (error) {
    await close();
    throw error;
  }
}
