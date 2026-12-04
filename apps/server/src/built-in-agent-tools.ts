import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { BuiltInAgentConnectorTool } from "@eldstad/protocol";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { tool, type Tool } from "@openai/agents";
import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { parseBuiltInAgentUrl, publicAgentFetch } from "./built-in-agent-http.js";
import { McpOAuthReconnectError } from "./built-in-agent-oauth.js";
import { observeAgentTool, type AgentRunTrace } from "./built-in-agent-run-trace.js";
import { applyMcpApprovalDraft, discoverMcpApprovalDraft, mcpApprovalAction, sameMcpApprovalAction,
  type McpApprovalControl, type McpApprovalTarget } from "./mcp-agent-approval.js";

type ConnectorConnection = { url: string; token?: string; oauth?: {
  token: (rejected?: string) => Promise<string>;
  reject: (rejected: string) => Promise<void>;
} };
type ConnectorTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
export type BuiltInAgentConnector = ConnectorConnection & { tools: string[]; approvalBinding?: string };
export const connectorToolName = /^[a-zA-Z0-9_.-]{1,64}$/;
type ToolAccess = { authorize: () => Promise<void>; signal: AbortSignal; transport?: typeof fetch; trace?: AgentRunTrace };
export type OpperWebContext = {
  requestText: readonly (string | null | undefined)[];
  relatedText?: readonly (string | undefined)[];
};

const toolTimeout = 10_000;
const searchTimeout = 20_000;
const outputLimit = 8_000;
const pageLinkLimit = 32;
const searchResults = z.object({ results: z.array(z.object({ url: z.string(), title: z.string(), snippet: z.string() })) });
const fetchedPage = z.object({ url: z.string(), content: z.string() });
const bareDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?=[/?]|$)/i;

function candidateUrl(value: string): string | undefined {
  try {
    return parseBuiltInAgentUrl(value).href;
  } catch {
    return undefined;
  }
}

function namedPageUrl(value: string): string | undefined {
  return candidateUrl(bareDomain.test(value) ? "https://" + value : value);
}

function publicAddresses(input: string, ignoreFragments = false) {
  const addresses = new Set<string>();
  for (const [, token] of input.matchAll(/(?:^|[\s<>"'`(\[])([^\s<>"'`()[\]\\]+)/g)) {
    const source = ignoreFragments ? token.split("#", 1)[0] : token;
    const https = /^https:\/\//i.test(source);
    const address = source.replace(https ? /[.,!?]+$/ : /[.,!?;:]+$/, "");
    if (!https && !bareDomain.test(address)) continue;
    const url = namedPageUrl(address);
    if (url) addresses.add(url);
  }
  return addresses;
}

function publicOrigins(messages: readonly (string | null | undefined)[]) {
  return new Set(Array.from(publicAddresses(messages.join("\n"), true), (address) => new URL(address).origin));
}

function sameOriginPageLinks(text: string, page: URL): string[] {
  const pending = fromMarkdown(text).children.toReversed();
  const definitions = new Map<string, string>();
  const links: ({ url: string } | { identifier: string })[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "link") links.push({ url: node.url });
    if (node.type === "linkReference") links.push({ identifier: node.identifier });
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ("children" in node) pending.push(...node.children.toReversed());
  }

  const addresses = new Set<string>();
  let totalLength = 0;
  for (const link of links) {
    const href = "url" in link ? link.url : definitions.get(link.identifier);
    const resolved = href && URL.parse(href, page);
    if (!resolved || resolved.origin !== page.origin || resolved.href === page.href) continue;
    const address = candidateUrl(resolved.href);
    if (!address || address.length > 2_000 || addresses.has(address) || totalLength + address.length > outputLimit) continue;
    addresses.add(address);
    totalLength += address.length;
    if (addresses.size === pageLinkLimit) break;
  }
  return [...addresses];
}

export function opperWebTools(context: OpperWebContext, provider: { baseUrl: string; apiKey: string }, access: ToolAccess,
  steering?: () => readonly string[]): Tool[] {
  const base = parseBuiltInAgentUrl(provider.baseUrl);
  const prefix = base.pathname.match(/^(.*)\/v3\/compat\/?$/)?.[1] ?? "";
  const searchEndpoint = new URL(base.origin);
  searchEndpoint.pathname = `${prefix}/v3/tools/web/search`;
  const fetchEndpoint = new URL(base.origin);
  fetchEndpoint.pathname = `${prefix}/v3/tools/web/fetch`;
  const headers = { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" };
  const addresses = publicAddresses(context.relatedText?.join("\n") ?? "");
  const requestOrigins = publicOrigins(context.requestText);
  const pageFetch = publicAgentFetch({ ...access, endpoint: fetchEndpoint, timeout: toolTimeout, maxBytes: 512 * 1024 });
  const searchFetch = publicAgentFetch({ ...access, endpoint: searchEndpoint, timeout: searchTimeout, maxBytes: 64 * 1024 });
  return [
    tool({
      name: "read_public_page",
      description: "Read a public HTTPS page on an origin named in the current request or saved instructions. You can also read exact URLs from conversation context, web search, or followableLinks from a page you read. Cite the URL if you use it.",
      parameters: z.object({ url: z.string().max(2_000) }),
      execute: ({ url }) => observeAgentTool(access.trace, "read_public_page", async (markOutcome) => {
        const address = namedPageUrl(url);
        if (!address) {
          markOutcome("blocked", { reason: "invalid_url" });
          return "Choose a valid public HTTPS address.";
        }
        const requested = new URL(address);
        if (!requestOrigins.has(requested.origin) && !addresses.has(address)
          && !(steering && publicOrigins(steering()).has(requested.origin))) {
          markOutcome("blocked", { url: requested.origin, reason: "link_not_allowed" });
          return "Choose a public HTTPS address on an origin named in the request or saved instructions, or use an exact link from conversation context, web search, or followableLinks.";
        }
        const displayUrl = requested.origin + requested.pathname;
        try {
          const response = await pageFetch(fetchEndpoint, {
            method: "POST", headers, body: JSON.stringify({ url: address, max_chars: outputLimit }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error("The page was unavailable.");
          }
          const page = fetchedPage.parse(await response.json());
          const canonicalUrl = candidateUrl(page.url);
          if (!canonicalUrl || canonicalUrl.length > 2_000) throw new Error("The page did not resolve to a public HTTPS URL.");
          const canonical = new URL(canonicalUrl);
          const text = page.content.slice(0, outputLimit).trim();
          // A redirect to a different origin cannot approve links on that origin.
          const followableLinks = canonical.origin === requested.origin ? sameOriginPageLinks(text, canonical) : [];
          for (const link of followableLinks) addresses.add(link);
          markOutcome("succeeded", { url: displayUrl });
          return { url: canonicalUrl, text, ...(followableLinks.length > 0 && { followableLinks }) };
        } catch (error) {
          markOutcome("failed", { url: displayUrl, reason: "fetch_failed" });
          throw error;
        }
      }),
    }),
    tool({
      name: "search_public_web",
      description: "Find public web sources. Use public search terms only and omit private details from the conversation.",
      parameters: z.object({ query: z.string().min(1).max(220) }),
      execute: ({ query }) => observeAgentTool(access.trace, "search_public_web", async () => {
        const response = await searchFetch(searchEndpoint, {
          method: "POST", headers,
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
      }),
    }),
  ];
}

async function loadConnectorTools(config: ConnectorConnection, access: ToolAccess) {
  const endpoint = parseBuiltInAgentUrl(config.url);
  const fetchConnector = publicAgentFetch({ ...access, endpoint, timeout: toolTimeout, maxBytes: 256 * 1024 });
  const fetchDisconnect = publicAgentFetch({ ...access, endpoint, timeout: 1_000, maxBytes: 2_048 });
  const oauth = config.oauth;
  let token = oauth ? await oauth.token() : config.token;
  let writeInProgress = false;
  const fetchMcp: typeof fetch = async (input, options) => {
    const disconnect = options?.method === "DELETE";
    const send = (accessToken?: string) => {
      const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      return (disconnect ? fetchDisconnect : fetchConnector)(input instanceof Request ? input.clone() : input, { ...options, headers });
    };
    const presented = token;
    const response = await send(presented);
    if (response.status !== 401 || disconnect || writeInProgress || !oauth || !presented) return response;
    await response.body?.cancel();
    const refreshed = await oauth.token(presented);
    token = refreshed;
    const retry = await send(refreshed);
    if (retry.status !== 401) return retry;
    await retry.body?.cancel();
    await oauth.reject(refreshed);
    throw new McpOAuthReconnectError();
  };
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: fetchMcp,
    requestInit: { redirect: "error" },
  });
  const client = new Client({ name: "Eldstad", version: "0.1.0" }, { listMaxPages: 3 });
  const close = async () => {
    if (!access.signal.aborted) await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect(transport, { timeout: toolTimeout, signal: access.signal });
    const listed = await client.listTools(undefined, { timeout: toolTimeout, signal: access.signal });
    const entries = new Map<string, ConnectorTool | null>();
    for (const entry of listed.tools) {
      entries.set(entry.name, entries.has(entry.name) ? null : entry);
    }
    const callApprovedTool = async (name: string, args: Record<string, unknown>) => {
      // A failed response can leave an action's outcome unknown. Never replay an approved write.
      if (writeInProgress) throw new Error("An approved tool call is already in progress.");
      writeInProgress = true;
      try {
        return await client.callTool({ name, arguments: args }, { timeout: toolTimeout, signal: access.signal });
      } finally {
        writeInProgress = false;
      }
    };
    return { client, entries, close, callApprovedTool };
  } catch (error) {
    await close();
    throw error;
  }
}

function markedReadOnly(entry: ConnectorTool): boolean {
  return entry.annotations?.readOnlyHint === true && entry.annotations.destructiveHint !== true;
}

export async function discoverBuiltInAgentConnector(config: ConnectorConnection, access: ToolAccess): Promise<BuiltInAgentConnectorTool[]> {
  const { entries, close } = await loadConnectorTools(config, access);
  try {
    const tools: BuiltInAgentConnectorTool[] = [];
    for (const [name, entry] of entries) {
      if (!entry || !connectorToolName.test(name)) continue;
      const title = (entry.title ?? entry.annotations?.title)?.trim().slice(0, 120);
      const description = entry.description?.trim().slice(0, 360);
      tools.push({ name, ...(title && { title }), ...(description && { description }), readOnly: markedReadOnly(entry) });
    }
    return tools.sort((left, right) => left.name.localeCompare(right.name));
  } finally {
    await close();
  }
}

export async function openBuiltInAgentConnector(
  config: BuiltInAgentConnector,
  access: ToolAccess,
  connectionNumber: number,
  approval?: McpApprovalControl,
): Promise<{ tools: Tool[]; approvalTargets: McpApprovalTarget[]; close: () => Promise<void> }> {
  const { client, entries, close, callApprovedTool } = await loadConnectorTools(config, access);
  const toolPrefix = connectionNumber === 1 ? "connector" : `connector_${connectionNumber}`;
  try {
    const legacy = config.tools.length > 0;
    const names = legacy ? config.tools : [...entries.keys()].filter((name) => entries.get(name) && connectorToolName.test(name)).sort();
    const approvalTargets: McpApprovalTarget[] = [];
    const tools: Tool[] = names.flatMap((name, index) => {
      const entry = entries.get(name);
      if (!entry || (legacy && !markedReadOnly(entry))) {
        throw new Error("A selected connector tool was unavailable or no longer marked read-only.");
      }
      const readOnly = markedReadOnly(entry);
      if (!readOnly && (!approval || !config.approvalBinding)) return [];
      const parameters = {
        ...entry.inputSchema,
        properties: (entry.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>,
        required: entry.inputSchema.required ?? [],
        additionalProperties: true as const,
      };
      const alias = `${toolPrefix}_${index + 1}`;
      const draft = !readOnly && discoverMcpApprovalDraft(name, entry.inputSchema);
      const target: McpApprovalTarget | undefined = readOnly ? undefined : {
        alias, toolName: name, serverUrl: config.url,
        binding: createHash("sha256").update(JSON.stringify([config.approvalBinding, entry])).digest("hex"),
        ...(draft && { draft }),
      };
      if (target) approvalTargets.push(target);
      return [tool<typeof parameters>({
        name: alias,
        description: `${readOnly ? "Read-only tool" : "Tool that requires approval"} ${entry.name} from MCP server ${connectionNumber}. ${entry.description ?? ""}`.slice(0, 600),
        parameters,
        strict: false,
        needsApproval: !readOnly,
        execute: (args, _context, details) => observeAgentTool(access.trace, name, async (markOutcome) => {
          let approvedArguments: Record<string, unknown> | undefined;
          let editedFields: string[] = [];
          if (target) {
            const resumed = approval?.resume;
            const call = details?.toolCall;
            if (resumed?.decision !== "approved" || call?.name !== alias || !approval) {
              return "This tool call has no matching approval.";
            }
            const action = mcpApprovalAction(target, call.callId, call.arguments);
            await access.authorize();
            if (!sameMcpApprovalAction(action, resumed.action)) {
              return "This tool call has no matching approval.";
            }
            const edits = await approval.consume(resumed.action);
            if (edits === null) return "This tool call has no matching approval.";
            approvedArguments = applyMcpApprovalDraft(resumed.action, edits);
            editedFields = Object.keys(edits).filter((key) => !isDeepStrictEqual(resumed.action.arguments[key], edits[key]));
            access.signal.throwIfAborted();
          }
          const result = approvedArguments ? await callApprovedTool(name, approvedArguments)
            : await client.callTool({ name, arguments: z.record(z.string(), z.unknown()).parse(args) },
              { timeout: toolTimeout, signal: access.signal });
          const editNotice = editedFields.length
            ? `The requester edited these arguments before approval: ${editedFields.join(", ")}. Do not report the original values as sent.\nConnector result: `
            : "";
          if (result.isError) {
            markOutcome("failed");
            return editNotice + (readOnly ? "The connector could not complete that lookup." : "The connector returned an error for this action.");
          }
          const resultData = result.structuredContent ?? result.content.flatMap((item) => item.type === "text" ? [item.text] : []);
          return (editNotice + JSON.stringify(resultData)).slice(0, outputLimit);
        }),
      })];
    });
    return { tools, approvalTargets, close };
  } catch (error) {
    await close();
    throw error;
  }
}
