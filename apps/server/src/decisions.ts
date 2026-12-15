import type { ChatUser, MessageDecision } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatStore } from "./store.js";
import { RequestError } from "./request-error.js";

export type DecisionSpec = Pick<MessageDecision, "choices" | "expiresAt" | "heading"> & { actorId: string };
export type DecisionRecord = DecisionSpec & { choiceId: string | null; decidedAt: string | null; revoked: boolean };

export function decisionView(record: DecisionRecord, viewer?: string, now = Date.now()): MessageDecision {
  const { choices, expiresAt, choiceId } = record;
  const state = choiceId ? "resolved" : record.revoked ? "revoked" : Date.parse(expiresAt) <= now ? "expired" : "pending";
  return { ...(record.heading && { heading: record.heading }), choices, expiresAt, state, choiceId, canDecide: state === "pending" && viewer === record.actorId };
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function invalid(): never { throw new RequestError(400, "Invalid decision request."); }
function identifier(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value)) invalid();
  return value.toLowerCase();
}
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}
function choiceKey(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(value)) invalid();
  return value;
}
function parseDecision(body: unknown) {
  const keys = ["requestId", "text", "actorId", "expiresAt", "choices"];
  if (body && Object.hasOwn(body, "heading")) keys.push("heading");
  const { requestId, heading, text, actorId, expiresAt, choices } = fields(body, keys);
  if (heading !== undefined && (typeof heading !== "string" || !heading || heading.trim() !== heading ||
      heading.length > 120 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(heading))) invalid();
  if (typeof text !== "string" || !text.trim() || text.length > 2000 || /[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", "")) ||
      typeof actorId !== "string" || !actorId || actorId.length > 256 || actorId.includes("\0") ||
      typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt ||
      !Array.isArray(choices) || choices.length < 2 || choices.length > 5) invalid();
  const buttons = choices.map((item): MessageDecision["choices"][number] => {
    const { id, label, style } = fields(item, ["id", "label", "style"]);
    if (typeof label !== "string" || !label || label.trim() !== label || label.length > 48 || /[\p{Cc}\p{Cf}]/u.test(label) ||
        (style !== "primary" && style !== "danger" && style !== "default")) invalid();
    return { id: choiceKey(id), label, style };
  });
  if (new Set(buttons.map(b => b.id)).size !== buttons.length ||
      new Set(buttons.map(b => b.label)).size !== buttons.length) invalid();
  return { requestId: identifier(requestId), text, spec: { ...(heading && { heading }), actorId, expiresAt, choices: buttons } };
}

function credential(request: FastifyRequest) {
  const match = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization ?? "");
  if (!match) throw new RequestError(403, "invalid_token");
  return match[1]!;
}

export function registerDecisions(app: FastifyInstance, store: ChatStore, requireUser: (request: FastifyRequest) => Promise<ChatUser>) {
  const producer = "/api/integrations/:id/decisions";
  app.post<{ Params: { id: string } }>(producer, async request => {
    const secret = credential(request);
    const input = parseDecision(request.body);
    return store.integrationDecision(identifier(request.params.id), secret, input.requestId, input);
  });
  app.route<{ Params: { id: string; requestId: string } }>({
    method: ["GET", "DELETE"], url: producer + "/:requestId",
    handler: async request => store.integrationDecision(identifier(request.params.id), credential(request),
      identifier(request.params.requestId), request.method === "DELETE" ? "revoke" : "read"),
  });
  app.route<{ Params: { id: string } }>({
    method: ["GET", "POST"], url: "/api/chat/messages/:id/decision",
    handler: async request => store.messageDecision((await requireUser(request)).id, identifier(request.params.id),
      request.method === "POST" ? choiceKey(fields(request.body, ["choiceId"]).choiceId) : undefined),
  });
}
