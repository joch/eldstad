import { toUSVString } from "node:util";
import { moderationReasonLimit, moderationResolutionActions, type ChatUser, type ModerationReportInput,
  type ModerationReportStatus, type ModerationResolutionInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { RequestError } from "./request-error.js";
import type { ChatStore } from "./store.js";

const uuid = { type: "string", format: "uuid" };
const reason = { type: "string", minLength: 1, maxLength: moderationReasonLimit };
const object = (properties: object, required = Object.keys(properties)) => ({
  type: "object", additionalProperties: false, required, properties,
});

function reasonText(value: string): string {
  const trimmed = toUSVString(value.trim());
  if (!trimmed || trimmed.includes("\u0000")) throw new RequestError(400, "Enter a reason.");
  return trimmed;
}

export function registerModerationRoutes(
  app: FastifyInstance, store: ChatStore, requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  app.post<{ Body: ModerationReportInput }>("/api/workspace/reports", { schema: {
    body: object({
      reason,
      target: { oneOf: [
        object({ kind: { const: "message" }, channelId: uuid, messageId: uuid }),
        object({ kind: { const: "profile" }, memberId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[^\\u0000]+$" } }),
      ] },
    }),
  } }, async (request, reply) => {
    const reporter = await requireUser(request);
    const { target } = request.body;
    const normalizedTarget = target.kind === "message"
      ? { ...target, channelId: target.channelId.toLowerCase(), messageId: target.messageId.toLowerCase() }
      : target;
    const result = await store.createModerationReport(reporter, { reason: reasonText(request.body.reason), target: normalizedTarget });
    return reply.code(201).send(result);
  });

  app.get<{ Querystring: { status?: ModerationReportStatus; before?: string } }>("/api/workspace/moderation/reports", {
    schema: { querystring: object({ status: { type: "string", enum: ["open", "resolved"] }, before: uuid }, []) },
  }, async (request) => {
    const moderator = await requireUser(request);
    const { status = "open", before } = request.query;
    return store.listModerationReports(moderator.id, status, before?.toLowerCase());
  });

  app.get<{ Params: { reportId: string }; Querystring: { before?: string } }>("/api/workspace/moderation/reports/:reportId", {
    schema: { params: object({ reportId: uuid }), querystring: object({ before: uuid }, []) },
  }, async (request, reply) => {
    const moderator = await requireUser(request);
    reply.header("Cache-Control", "no-store");
    return store.getModerationReportReview(moderator.id, request.params.reportId.toLowerCase(), request.query.before?.toLowerCase());
  });

  app.post<{ Params: { reportId: string }; Body: ModerationResolutionInput }>("/api/workspace/moderation/reports/:reportId/resolve", {
    schema: { params: object({ reportId: uuid }), body: object({ action: { type: "string", enum: moderationResolutionActions }, reason }) },
  }, async (request) => {
    const moderator = await requireUser(request);
    const report = await store.resolveModerationReport(moderator, request.params.reportId.toLowerCase(), {
      action: request.body.action, reason: reasonText(request.body.reason),
    });
    return { report };
  });
}
