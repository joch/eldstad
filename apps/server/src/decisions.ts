import type { ChatUser, DecisionEvent, MessageDecision } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatStore } from "./store.js";
import { RequestError } from "./request-error.js";

export type DecisionSpec = Pick<MessageDecision, "choices" | "expiresAt" | "heading"> & { actorId: string };
export type DecisionRecord = DecisionSpec & { choiceId: string | null; decidedAt: string | null; revoked: boolean;
  live?: DecisionRecord & { requestId: string; text: string; events: DecisionEvent[] };
};

export function decisionView(record: DecisionRecord, viewer?: string, now = Date.now()): MessageDecision {
  const { choices, expiresAt, choiceId } = record;
  const state = choiceId ? "resolved" : record.revoked ? "revoked" : Date.parse(expiresAt) <= now ? "expired" : "pending";
  const live = record.live;
  return { ...(live && { live: { ...decisionView(live, viewer, now), requestId: live.requestId, text: live.text, events: live.events } }),
    ...(record.heading && { heading: record.heading }), choices, expiresAt, state, choiceId, canDecide: state === "pending" && viewer === record.actorId };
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
  type Params = { id: string; requestId: string };
  app.post<{ Params: Params }>(producer + "/:requestId/live", async request => {
    const secret = credential(request);
    if (!request.body || typeof request.body !== "object") invalid();
    const { parentChoiceId, ...body } = request.body as Record<string, unknown>;
    const input = parseDecision(body);
    return store.integrationDecision(identifier(request.params.id), secret, input.requestId,
      { ...input, parent: { id: identifier(request.params.requestId), choice: choiceKey(parentChoiceId) } });
  });
  app.post<{ Params: Params }>(producer + "/:requestId/events", async request => {
    const secret = credential(request);
    const { eventId, stage, text } = fields(request.body, ["eventId", "stage", "text"]);
    if ((stage !== "start" && stage !== "exit" && stage !== "launch-error") ||
        typeof text !== "string" || !text.trim() || text.length > 2000 || text.includes(secret) ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replaceAll("\n", ""))) invalid();
    await store.integrationDecision(identifier(request.params.id), secret, identifier(request.params.requestId),
      { event: { eventId: identifier(eventId), stage, text } });
    return { ok: true };
  });
  app.route<{ Params: { id: string; requestId: string } }>({
    method: ["GET", "DELETE"], url: producer + "/:requestId",
    handler: async request => store.integrationDecision(identifier(request.params.id), credential(request),
      identifier(request.params.requestId), request.method === "DELETE" ? "revoke" : "read"),
  });
  app.route<{ Params: { id: string } }>({
    method: ["GET", "POST"], url: "/api/chat/messages/:id/decision",
    handler: async request => {
      const user = await requireUser(request);
      const id = identifier(request.params.id);
      if (request.method === "GET") return store.messageDecision(user.id, id);
      const child = request.body && Object.hasOwn(request.body, "requestId");
      const body = fields(request.body, child ? ["choiceId", "requestId"] : ["choiceId"]);
      return store.messageDecision(user.id, id, choiceKey(body.choiceId), child ? identifier(body.requestId) : undefined);
    },
  });
}
