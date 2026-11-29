import type { ChannelAgentWorkflowInput, ChatUser, StartChannelAgentWorkflowInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatReadLimiter } from "./chat-read-limiter.js";
import { RequestError, type ChatStore } from "./store.js";

type ChannelParams = { id: string };
type WorkflowParams = ChannelParams & { workflowId: string };

const uuid = { type: "string", format: "uuid" };
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const channelParams = { type: "object", required: ["id"], properties: { id: uuid } };
const workflowParams = { type: "object", required: ["id", "workflowId"], properties: { id: uuid, workflowId: uuid } };
const workflowInput = {
  type: "object", additionalProperties: false,
  required: ["agentId", "label", "placement", "audience", "enabled", "prompt", "fields"],
  properties: {
    agentId: uuid, label: text(44), placement: { type: "string", enum: ["header", "menu"] },
    audience: { type: "string", enum: ["members", "managers"] }, enabled: { type: "boolean" }, prompt: text(4_000),
    fields: { type: "array", maxItems: 10, items: {
      type: "object", additionalProperties: false, required: ["id", "label", "kind", "required"],
      properties: {
        id: uuid, label: text(64), kind: { type: "string", enum: ["short_text", "long_text", "choice"] },
        required: { type: "boolean" }, options: { type: "array", minItems: 1, maxItems: 12, items: text(80) },
      },
    } },
  },
};
const startInput = {
  type: "object", additionalProperties: false, required: ["idempotencyKey", "values"],
  properties: {
    idempotencyKey: uuid,
    values: { type: "object", maxProperties: 10, propertyNames: uuid, additionalProperties: { type: "string", maxLength: 2_000 } },
  },
};

const invalidControl = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

function multiline(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function singleLine(value: string, message: string): string {
  const trimmed = value.trim();
  if (!trimmed || /\p{Cc}/u.test(trimmed)) throw new RequestError(400, message);
  return trimmed;
}

function normalizeDefinition(input: ChannelAgentWorkflowInput): ChannelAgentWorkflowInput {
  const label = singleLine(input.label, "Enter a valid workflow button label.");
  const prompt = multiline(input.prompt);
  if (!prompt || invalidControl.test(prompt)) throw new RequestError(400, "Enter a valid prompt for the agent.");
  const ids = new Set<string>();
  const fields = input.fields.map((field) => {
    const id = field.id.toLowerCase();
    if (ids.has(id)) throw new RequestError(400, "Each form field needs a distinct ID.");
    ids.add(id);
    const label = singleLine(field.label, "Enter a valid label for each form field.");
    if (field.kind !== "choice") {
      if (field.options) throw new RequestError(400, "Only choice fields can have options.");
      return { ...field, id, label };
    }
    const options = field.options?.map((option) => singleLine(option, "Enter a valid label for each choice."));
    if (!options?.length || new Set(options).size !== options.length) {
      throw new RequestError(400, "A choice field needs distinct options.");
    }
    return { ...field, id, label, options };
  });
  return { ...input, agentId: input.agentId.toLowerCase(), label, prompt, fields };
}

function normalizeStart(input: StartChannelAgentWorkflowInput): StartChannelAgentWorkflowInput {
  const values = new Map<string, string>();
  for (const [id, raw] of Object.entries(input.values)) {
    const fieldId = id.toLowerCase();
    if (values.has(fieldId)) throw new RequestError(400, "Each submitted form field needs a distinct ID.");
    const value = multiline(raw);
    if (invalidControl.test(value)) throw new RequestError(400, "A submitted field contains an invalid character.");
    values.set(fieldId, value);
  }
  return { idempotencyKey: input.idempotencyKey.toLowerCase(), values: Object.fromEntries(values) };
}

export function registerChannelAgentWorkflowRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  limitChatRead: ChatReadLimiter,
): void {
  const path = "/api/chat/channels/:id/workflows";
  app.get<{ Params: ChannelParams }>(path, { schema: { params: channelParams } }, (request, reply) =>
    limitChatRead(reply.raw, async () => store.channelAgentWorkflows((await requireUser(request)).id, request.params.id.toLowerCase())));
  app.post<{ Params: ChannelParams; Body: ChannelAgentWorkflowInput }>(path, { schema: { params: channelParams, body: workflowInput } },
    async (request, reply) => {
      const user = await requireUser(request);
      const snapshot = await store.saveChannelAgentWorkflow(user.id, request.params.id.toLowerCase(), normalizeDefinition(request.body));
      return reply.code(201).send(snapshot);
    });
  app.put<{ Params: WorkflowParams; Body: ChannelAgentWorkflowInput }>(path + "/:workflowId", {
    schema: { params: workflowParams, body: workflowInput },
  }, async (request) => store.saveChannelAgentWorkflow((await requireUser(request)).id, request.params.id.toLowerCase(),
    normalizeDefinition(request.body), request.params.workflowId.toLowerCase()));
  app.post<{ Params: WorkflowParams; Body: StartChannelAgentWorkflowInput }>(path + "/:workflowId/runs", {
    schema: { params: workflowParams, body: startInput },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const run = await store.startChannelAgentWorkflow(user.id, request.params.id.toLowerCase(), request.params.workflowId.toLowerCase(),
      normalizeStart(request.body));
    return reply.code(201).send(run);
  });
}
