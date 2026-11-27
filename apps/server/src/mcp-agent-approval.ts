import { isDeepStrictEqual, toUSVString } from "node:util";
import type { AgentApprovalDraft, AgentApprovalDraftEdits, AgentApprovalDraftField } from "@eldstad/protocol";
import { z } from "zod";

export type McpApprovalTarget = {
  alias: string;
  toolName: string;
  serverUrl: string;
  binding: string;
  draft?: AgentApprovalDraft;
};

export type McpApprovalAction = McpApprovalTarget & {
  callId: string;
  arguments: Record<string, unknown>;
};

export type McpApprovalResume = {
  state: string;
  action: McpApprovalAction;
  decision: "approved" | "declined";
};

export type McpApprovalControl = {
  resume?: McpApprovalResume;
  consume(action: McpApprovalAction): Promise<AgentApprovalDraftEdits | null>;
};

export class AgentToolApprovalRequired extends Error {
  constructor(readonly state: string, readonly action: McpApprovalAction) {
    super("This MCP tool call needs approval.");
  }
}

const maxArgumentsBytes = 12 * 1024;
export const maxMcpApprovalStateBytes = 2 * 1024 * 1024;
const maxDraftRecipients = 50;
const sendVerbs = new Set(["send", "post", "reply", "publish"]);
const messageNames = new Set([
  "email", "emails", "mail", "gmail", "outlook", "message", "messages", "chat", "dm", "thread", "sms",
  "slack", "discord", "telegram", "whatsapp", "teams",
]);
const recipientFields = new Map([
  ["to", "To"], ["recipient", "To"], ["recipients", "To"], ["toemail", "To"], ["toemails", "To"],
  ["recipientemail", "To"], ["recipientemails", "To"], ["cc", "Cc"], ["bcc", "Bcc"],
]);
const bodyFields = new Set([
  "body", "text", "message", "content", "bodytext", "textbody", "messagebody", "messagetext", "emailbody",
  "emailtext", "plainbody", "plaintextbody", "plaintext", "bodyplain",
]);
const richBodyFields = new Set(["html", "bodyhtml", "htmlbody", "htmlcontent", "blocks", "embeds", "cards"]);
const complexSchemaKeys = [
  "$ref", "$dynamicRef", "$recursiveRef", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "const", "enum",
];
const emailAddress = z.email();

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function schemaBound(value: unknown, fallback: number): number | undefined {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function draftFieldName(key: string) {
  return key.replace(/[_.-]/g, "").toLowerCase();
}

function draftStringSchema(value: unknown, allowEmail: boolean) {
  const schema = objectRecord(value);
  if (!schema || schema.type !== "string" || schema.readOnly === true || schema.writeOnly === true ||
      complexSchemaKeys.some((key) => Object.hasOwn(schema, key)) ||
      ["pattern", "contentEncoding", "contentMediaType", "contentSchema"].some((key) => Object.hasOwn(schema, key)) ||
      (schema.format !== undefined && !(allowEmail && schema.format === "email"))) return;
  const minLength = schemaBound(schema.minLength, 0);
  const maxLength = schemaBound(schema.maxLength, maxArgumentsBytes);
  if (minLength === undefined || maxLength === undefined || minLength > maxLength || minLength > maxArgumentsBytes) return;
  return {
    minLength, maxLength: Math.min(maxLength, maxArgumentsBytes),
    ...(schema.format === "email" && { format: "email" as const }),
  };
}

function draftRecipientField(key: string, label: string, value: unknown): AgentApprovalDraftField | undefined {
  const schema = objectRecord(value);
  if (schema?.type !== "array") {
    const field = draftStringSchema(value, true);
    return field && { key, label, kind: "text", ...field };
  }
  if (schema.readOnly === true || schema.writeOnly === true || complexSchemaKeys.some((key) => Object.hasOwn(schema, key)) ||
      ["contains", "minContains", "maxContains", "prefixItems", "unevaluatedItems", "additionalItems"].some((key) => Object.hasOwn(schema, key)) ||
      schema.uniqueItems === true) return;
  const field = draftStringSchema(schema.items, true);
  const minItems = schemaBound(schema.minItems, 0);
  const maxItems = schemaBound(schema.maxItems, maxDraftRecipients);
  if (!field || minItems === undefined || maxItems === undefined || minItems > maxItems || minItems > maxDraftRecipients) return;
  return { key, label, kind: "recipients", ...field, minItems, maxItems: Math.min(maxItems, maxDraftRecipients) };
}

export function discoverMcpApprovalDraft(toolName: string, inputSchema: unknown): AgentApprovalDraft | undefined {
  const parts = toolName.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/);
  if (!parts.some((part) => sendVerbs.has(part)) || !parts.some((part) => messageNames.has(part))) return;
  const schema = objectRecord(inputSchema);
  const properties = objectRecord(schema?.properties);
  if (!schema || schema.type !== "object" || !properties ||
      [...complexSchemaKeys, "patternProperties", "dependencies", "dependentSchemas"].some((key) => Object.hasOwn(schema, key))) return;
  const recipients: AgentApprovalDraftField[] = [];
  const subjects: AgentApprovalDraftField[] = [];
  const bodies: AgentApprovalDraftField[] = [];
  for (const [key, value] of Object.entries(properties)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key)) continue;
    const name = draftFieldName(key);
    const recipient = recipientFields.get(name);
    if (recipient) {
      const field = draftRecipientField(key, recipient, value);
      if (field) recipients.push(field);
    } else if (bodyFields.has(name) || name === "subject") {
      const field = draftStringSchema(value, false);
      if (!field) continue;
      if (name === "subject") subjects.push({ key, label: "Subject", kind: "text", ...field });
      else bodies.push({ key, label: "Message", kind: "multiline", ...field });
    }
  }
  if (bodies.length) return { fields: [...recipients, ...subjects, ...bodies] };
}

function canStoreText(text: string) {
  return !text.includes("\0") && toUSVString(text) === text;
}

function validDraftValue(field: AgentApprovalDraftField, value: unknown) {
  function validString(text: unknown, multiline: boolean) {
    if (typeof text !== "string" || !canStoreText(text) || (!multiline && /[\p{Cc}\u2028\u2029]/u.test(text))) return false;
    const length = Array.from(text).length;
    return length >= (field.minLength ?? 0) && length <= (field.maxLength ?? maxArgumentsBytes) &&
      (field.format !== "email" || emailAddress.safeParse(text).success);
  }
  return field.kind === "recipients"
    ? Array.isArray(value) && value.length >= (field.minItems ?? 0) && value.length <= (field.maxItems ?? maxDraftRecipients) &&
      value.every((item) => validString(item, false))
    : validString(value, field.kind === "multiline");
}

export function mcpApprovalAction(target: McpApprovalTarget, callId: string, rawArguments: string): McpApprovalAction {
  if (!callId || callId.length > 256 || !canStoreText(callId) || Buffer.byteLength(rawArguments) > maxArgumentsBytes) {
    throw new Error("The tool call is too large to review.");
  }
  const args: unknown = JSON.parse(rawArguments);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("The tool call requires object arguments.");

  // Reject deeply nested input and unsafe property names before comparing or rendering it.
  const queue = [{ value: args, depth: 0 }];
  while (queue.length) {
    const { value, depth } = queue.pop()!;
    if (depth > 20) throw new Error("The tool call is too deeply nested to review.");
    for (const [key, child] of Object.entries(value)) {
      if (!canStoreText(key) || key === "__proto__" || key === "constructor" || key === "prototype" ||
          (typeof child === "string" && !canStoreText(child)) ||
          (typeof child === "number" && !Number.isFinite(child))) throw new Error("The tool call arguments are invalid.");
      if (child && typeof child === "object") queue.push({ value: child, depth: depth + 1 });
    }
  }
  // Compare the JSON that the user will see and the transport will serialize.
  const original = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
  const { draft, ...identity } = target;
  const fields = draft?.fields.filter((field) => Object.hasOwn(original, field.key) && validDraftValue(field, original[field.key]));
  const bodyKeys = Object.keys(original).map(draftFieldName).filter((key) => bodyFields.has(key) || richBodyFields.has(key));
  const draftIsUnambiguous = fields && bodyKeys.length === 1 && fields.some(({ kind }) => kind === "multiline") &&
    new Set(fields.map(({ label }) => label)).size === fields.length;
  // Review an action as a draft only when there is one unambiguous message body to edit.
  return {
    ...identity, callId, arguments: original,
    ...(draftIsUnambiguous && { draft: { fields } }),
  };
}

export function applyMcpApprovalDraft(action: McpApprovalAction, edits: AgentApprovalDraftEdits): Record<string, unknown> {
  const changed = Object.entries(edits);
  if (!changed.length) return action.arguments;
  const args = { ...action.arguments };
  for (const [key, value] of changed) {
    const field = action.draft?.fields.find((candidate) => candidate.key === key);
    if (!field || !Object.hasOwn(action.arguments, key)) throw new Error("Only the displayed draft fields can be edited.");
    if (!validDraftValue(field, value)) throw new Error(`Check the draft’s ${field.label.toLowerCase()} field.`);
    args[key] = value;
  }
  if (Buffer.byteLength(JSON.stringify(args)) > maxArgumentsBytes) throw new Error("The edited draft is too large.");
  return args;
}

export function sameMcpApprovalAction(current: McpApprovalAction, checkpoint: McpApprovalAction) {
  if (checkpoint.draft) return isDeepStrictEqual(current, checkpoint);
  // A checkpoint created before draft metadata was introduced can still authorize its original arguments.
  const { draft, ...original } = current;
  return isDeepStrictEqual(original, checkpoint);
}
