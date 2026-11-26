import type { ChatSearchFilters, ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { RequestError, type ChatStore } from "./store.js";

type SearchQuery = Omit<ChatSearchFilters, "hasFile"> & { q: string; hasFile?: "true" | "false" };

const utcDateTime = {
  type: "string",
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$",
};

const searchSchema = {
  querystring: {
    type: "object", additionalProperties: false, required: ["q"],
    properties: {
      q: { type: "string" },
      channelId: { type: "string", format: "uuid" },
      authorId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[^\\u0000]+$" },
      since: utcDateTime,
      until: utcDateTime,
      hasFile: { type: "string", enum: ["true", "false"] },
    },
  },
};

function searchDate(value: string | undefined): Date | undefined {
  if (value === undefined) return;
  const date = new Date(value);
  const milliseconds = value.length > 20 ? value.slice(20, -1).padEnd(3, "0") : "000";
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== `${value.slice(0, 19)}.${milliseconds}Z`) {
    throw new RequestError(400, "Enter a valid search date.");
  }
  return date;
}

export function registerSearchRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
): void {
  app.get<{ Querystring: SearchQuery }>("/api/chat/search", { schema: searchSchema }, async (request) => {
    const user = await requireUser(request);
    const { q: text, channelId, authorId, since: start, until: end } = request.query;
    const q = text.trim();
    const since = searchDate(start);
    const until = searchDate(end);
    const hasFile = request.query.hasFile === "true";
    if (since && until && since >= until) throw new RequestError(400, "The end of the date range must follow the start.");
    if (!q && !(channelId || authorId || since || until || hasFile)) {
      throw new RequestError(400, "Enter a search query or select a filter.");
    }
    if (q.length === 1 || q.length > 200 || q.includes("\u0000")) {
      throw new RequestError(400, "Enter a search query between 2 and 200 characters.");
    }
    return store.searchMessages(user.id, q, channelId?.toLowerCase(), { since, until }, { authorId, hasFile });
  });
}
