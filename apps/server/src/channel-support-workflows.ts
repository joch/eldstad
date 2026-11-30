import type { ChannelSupportWorkflowInput, ChatUser, CreateChannelSupportCaseInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatReadLimiter } from "./chat-read-limiter.js";
import { RequestError, type ChatStore } from "./store.js";

type ChannelParams = { id: string };
type CaseParams = ChannelParams & { threadId: string };
type WorkflowParams = ChannelParams & { workflowId: string };
type CaseTransition = { action: "assign" | "resolve" };

const uuid = { type: "string", format: "uuid" };
const channelParams = { type: "object", required: ["id"], properties: { id: uuid } };
const caseParams = {
  type: "object", required: ["id", "threadId"], properties: { id: uuid, threadId: uuid },
};
const workflowParams = {
  type: "object", required: ["id", "workflowId"], properties: { id: uuid, workflowId: uuid },
};
const workflowInput = {
  type: "object", additionalProperties: false,
  required: ["agentId", "label", "placement", "audience", "askImpact", "enabled"],
  properties: {
    agentId: uuid,
    label: { type: "string", minLength: 1, maxLength: 44 },
    placement: { type: "string", enum: ["header", "menu"] },
    audience: { type: "string", enum: ["members", "managers"] },
    askImpact: { type: "boolean" },
    enabled: { type: "boolean" },
  },
};
const caseInput = {
  type: "object", additionalProperties: false, required: ["subject", "description", "idempotencyKey"],
  properties: {
    subject: { type: "string", minLength: 1, maxLength: 100 },
    description: { type: "string", minLength: 1, maxLength: 2_000 },
    impact: { type: "string", enum: ["individual", "team", "service"] },
    idempotencyKey: uuid,
    workflowId: uuid,
  },
};
const caseTransition = {
  type: "object", additionalProperties: false, required: ["action"],
  properties: { action: { type: "string", enum: ["assign", "resolve"] } },
};

function normalizedWorkflow(input: ChannelSupportWorkflowInput): ChannelSupportWorkflowInput {
  const label = input.label.trim();
  if (!label || /\p{Cc}/u.test(label)) throw new RequestError(400, "Enter a valid workflow button label.");
  return { ...input, agentId: input.agentId.toLowerCase(), label };
}

export function registerChannelSupportWorkflowRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  limitChatRead: ChatReadLimiter,
): void {
  const path = "/api/chat/channels/:id/support-workflow";
  app.get<{ Params: ChannelParams }>(path, { schema: { params: channelParams } }, (request, reply) =>
    limitChatRead(reply.raw, async () => store.channelSupportWorkflow((await requireUser(request)).id, request.params.id.toLowerCase())));
  app.put<{ Params: ChannelParams; Body: ChannelSupportWorkflowInput }>(path, {
    schema: { params: channelParams, body: workflowInput },
  }, async (request) => {
    const user = await requireUser(request);
    return store.saveChannelSupportWorkflow(user.id, request.params.id.toLowerCase(), normalizedWorkflow(request.body));
  });
  app.post<{ Params: ChannelParams; Body: ChannelSupportWorkflowInput }>(path, {
    schema: { params: channelParams, body: workflowInput },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const snapshot = await store.saveChannelSupportWorkflow(user.id, request.params.id.toLowerCase(), normalizedWorkflow(request.body),
      { kind: "create" });
    return reply.code(201).send(snapshot);
  });
  app.put<{ Params: WorkflowParams; Body: ChannelSupportWorkflowInput }>(path + "/:workflowId", {
    schema: { params: workflowParams, body: workflowInput },
  }, async (request) => {
    const user = await requireUser(request);
    return store.saveChannelSupportWorkflow(user.id, request.params.id.toLowerCase(), normalizedWorkflow(request.body),
      { kind: "edit", id: request.params.workflowId.toLowerCase() });
  });
  app.post<{ Params: ChannelParams; Body: CreateChannelSupportCaseInput }>(path + "/cases", {
    schema: { params: channelParams, body: caseInput },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const subject = request.body.subject.trim();
    const description = request.body.description.replace(/\r\n?/g, "\n").trim();
    if (!subject || /\p{Cc}/u.test(subject) || !description || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(description)) {
      throw new RequestError(400, "Enter a subject and description for the support case.");
    }
    const supportCase = await store.createChannelSupportCase(user.id, request.params.id.toLowerCase(), {
      ...request.body, subject, description, idempotencyKey: request.body.idempotencyKey.toLowerCase(),
      ...(request.body.workflowId && { workflowId: request.body.workflowId.toLowerCase() }),
    });
    return reply.code(201).send({ supportCase });
  });
  app.patch<{ Params: CaseParams; Body: CaseTransition }>(path + "/cases/:threadId", {
    schema: { params: caseParams, body: caseTransition },
  }, async (request) => ({
    supportCase: await store.transitionChannelSupportCase((await requireUser(request)).id, request.params.id.toLowerCase(),
      request.params.threadId.toLowerCase(), request.body.action),
  }));
}
