import type { AgentScope, ChatTypingEvent } from "@eldstad/protocol";
import * as z from "zod";
import { agentOperationScope, RequestError, type AgentPrincipal, type ChatStore } from "./store.js";

type ToolResult = Record<string, unknown>;

interface AgentTool {
  name: string;
  description: string;
  scopes: readonly AgentScope[];
  schema: z.ZodType;
  readOnly: boolean;
  invoke: (agent: AgentPrincipal, input: unknown) => Promise<ToolResult>;
}

export type PublishAgentTyping = (
  actor: ChatTypingEvent["actor"] & { kind: "agent" }, channelId: string, threadId: string, active: boolean,
) => void;

function defineTool<S extends z.ZodType>(
  tool: Omit<AgentTool, "schema" | "invoke"> & { schema: S },
  run: (agent: AgentPrincipal, input: z.output<S>) => Promise<ToolResult>,
): AgentTool {
  return {
    ...tool,
    invoke: async (agent, input) => {
      const checked = tool.schema.safeParse(input);
      if (!checked.success) throw new RequestError(400, "Supply valid arguments for this Eldstad tool.");
      return run(agent, checked.data);
    },
  };
}

const resourceId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const cursorInput = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const text = (length: number) => z.string().max(length).trim().min(1).refine((value) => !value.includes("\u0000"));
const reference = text(2048);
const link = reference.refine((value) => {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}, "Use an HTTP or HTTPS link.");

function localId(origin: string, collection: "threads" | "handoffs", ref: string): string {
  if (resourceId.test(ref)) return ref.toLowerCase();
  let url: URL | undefined;
  try {
    url = new URL(ref);
  } catch {
    // Only an opaque ID or a canonical URL identifies a resource.
  }
  if (url?.origin === origin && !url.username && !url.password && !url.search && !url.hash) {
    const [, resource, id, ...rest] = url.pathname.split("/");
    if (resource === collection && id && rest.length === 0 && resourceId.test(id)) return id.toLowerCase();
  }
  throw new RequestError(400, `Use an Eldstad ${collection === "threads" ? "thread" : "handoff"} ID or a permalink from this instance.`);
}

export function makeAgentTools(store: ChatStore, origin: string, publishTyping: PublishAgentTyping) {
  const threadId = (ref: string) => localId(origin, "threads", ref);
  const threadUrl = (id: string) => `${origin}/threads/${id}`;
  return [
    defineTool({
      name: "eldstad_read_channel_history",
      description: "Read recent posts in an Eldstad channel, optionally before a message or reply. Use nextCursor to read older posts. Use eldstad_read_thread for replies.",
      scopes: ["channels:read"], readOnly: true,
      schema: z.strictObject({
        channelId: z.string().regex(resourceId), beforeMessageId: z.string().regex(resourceId).optional(), cursor: cursorInput.optional(),
      }).refine(({ beforeMessageId, cursor }) => beforeMessageId === undefined || cursor === undefined),
    }, (agent, { channelId, beforeMessageId, cursor }) => store.readAgentChannelHistory(agent, channelId.toLowerCase(),
      beforeMessageId ? { beforeMessageId: beforeMessageId.toLowerCase() } : { before: cursor })),
    defineTool({
      name: "eldstad_read_thread",
      description: "Read an Eldstad thread from its ID or permalink. Use throughMessageId to stop at a particular message, and nextCursor to read more replies.",
      scopes: ["threads:read"], readOnly: true,
      schema: z.strictObject({ threadRef: reference, cursor: cursorInput.optional(), throughMessageId: z.string().regex(resourceId).optional() }),
    }, async (agent, { threadRef, cursor, throughMessageId }) => {
      const id = threadId(threadRef);
      return { ...await store.readAgentThread(agent, id, cursor, throughMessageId?.toLowerCase()), threadUrl: threadUrl(id) };
    }),
    defineTool({
      name: "eldstad_list_thread_participants",
      description: "Find the people who can receive an agent handoff in a particular Eldstad thread.",
      scopes: ["threads:read"], readOnly: true,
      schema: z.strictObject({ threadRef: reference, cursor: text(128).optional() }),
    }, (agent, { threadRef, cursor }) => store.listAgentThreadParticipants(agent, threadId(threadRef), cursor)),
    defineTool({
      name: "eldstad_create_handoff",
      description: "Post a handoff to a person in an Eldstad thread. Look up the person's ID with eldstad_list_thread_participants. Generate a UUID and reuse it if this send must be retried.",
      scopes: ["handoffs:send"], readOnly: false,
      schema: z.strictObject({
        threadRef: reference, recipientId: text(128), summary: text(2400), request: text(1200),
        references: z.array(link).max(6).optional(), idempotencyKey: z.string().uuid(),
      }),
    }, async (agent, { threadRef, references, idempotencyKey, ...input }) => {
      const handoff = await store.createAgentHandoff(agent, {
        ...input, threadId: threadId(threadRef), references: references ?? [], idempotencyKey: idempotencyKey.toLowerCase(),
      });
      return { handoff, handoffUrl: `${origin}/handoffs/${handoff.id}`, threadUrl: threadUrl(handoff.threadId) };
    }),
    defineTool({
      name: "eldstad_pick_up_handoff",
      description: "Pick up a handoff addressed to your owner. Use its Eldstad URL or ID. Read the returned thread and include the handoff ID when posting your answer.",
      scopes: ["handoffs:pick_up"], readOnly: false,
      schema: z.strictObject({ handoffRef: reference }),
    }, async (agent, { handoffRef }) => {
      const handoff = await store.pickUpAgentHandoff(agent, localId(origin, "handoffs", handoffRef));
      return { handoff, handoffUrl: `${origin}/handoffs/${handoff.id}`, threadUrl: threadUrl(handoff.threadId) };
    }),
    defineTool({
      name: "eldstad_post_message",
      description: "Start a conversation in an Eldstad channel the bot can access and its owner can post in. Include a single-line title only for a forum topic. For replies use eldstad_reply_to_thread. Generate a UUID and reuse it for retries.",
      scopes: ["channels:write"], readOnly: false,
      schema: z.strictObject({
        channelId: z.string().regex(resourceId), body: text(8000), title: z.string().optional(), idempotencyKey: z.string().uuid(),
      }),
    }, async (agent, { channelId, body, title, idempotencyKey }) => {
      const message = await store.postAsAgent(agent, {
        channelId: channelId.toLowerCase(), threadId: null, body, title, idempotencyKey: idempotencyKey.toLowerCase(),
      });
      return { message, messageUrl: `${origin}/messages/${message.id}`, threadUrl: threadUrl(message.id) };
    }),
    defineTool({
      name: "eldstad_reply_to_thread",
      description: "Post a reply in an Eldstad thread. To complete a handoff you picked up, include its ID. Generate a UUID and reuse it if this reply must be retried.",
      scopes: ["threads:reply"], readOnly: false,
      schema: z.strictObject({
        threadRef: reference, body: text(8000), idempotencyKey: z.string().uuid(), handoffId: z.string().regex(resourceId).optional(),
      }),
    }, async (agent, { threadRef, body, idempotencyKey, handoffId }) => {
      const message = await store.postAsAgent(agent, {
        threadId: threadId(threadRef), body, idempotencyKey: idempotencyKey.toLowerCase(), handoffId: handoffId?.toLowerCase(),
      });
      return { message, messageUrl: `${origin}/messages/${message.id}` };
    }),
    defineTool({
      name: "eldstad_set_thread_working",
      description: "Show a temporary working indicator in an Eldstad thread. Set active to true while preparing a reply and to false when done. Refresh at most once every three seconds while working. The indicator expires automatically.",
      scopes: ["threads:reply"], readOnly: false,
      schema: z.strictObject({ threadRef: reference, active: z.boolean() }),
    }, async (agent, { threadRef, active }) => {
      const id = threadId(threadRef);
      const { channelId, author } = await store.authorizeAgentTyping(agent, id);
      publishTyping({ id: author.id, name: author.name, kind: "agent" }, channelId, id, active);
      return { accepted: true };
    }),
  ];
}

export function availableTools(tools: AgentTool[], agent: AgentPrincipal) {
  // Advertise the credential's actual write scope for replies and typing.
  return tools.map((tool) => ({ ...tool, scopes: tool.scopes.map((scope) => agentOperationScope(agent, scope)) }))
    .filter((tool) => tool.scopes.every((scope) => agent.scopes.includes(scope)));
}

export function toolAnnotations(tool: AgentTool) {
  return { readOnlyHint: tool.readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false };
}

export function toolDescriptor(tool: AgentTool) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.schema, { io: "input" }),
    annotations: toolAnnotations(tool),
  };
}
