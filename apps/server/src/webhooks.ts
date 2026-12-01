import type { WebhookCredentials } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { normalizeDiscordPayload } from "./discord.js";
import { normalizeSlackPayload } from "./slack.js";
import { type ChatStore, RequestError } from "./store.js";
import { record, WebhookPayloadError } from "./webhook-payload.js";

const HOOK_PREFIX = "/api/hooks/incoming";
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const DELIVERY_KEY = /^[\x21-\x7e]{1,128}$/;

type HookParameters = { id: string; secret: string };
type DiscordQuery = { wait?: unknown; thread_id?: unknown };

function webhookFormat({ body, query }: FastifyRequest): "slack" | "discord" | "mixed" {
  const message = record(body);
  if (message) {
    const slack = ["text", "blocks", "mrkdwn", "thread_ts"].some((key) => Object.hasOwn(message, key));
    const discord = ["content", "embeds", "thread_name"].some((key) => Object.hasOwn(message, key));
    if (discord) return slack ? "mixed" : "discord";
    // Both formats have an attachments field. On its own it is a Slack legacy payload.
    if (slack || Object.hasOwn(message, "attachments")) return "slack";
  }
  const params = record(query);
  return params?.wait !== undefined || params?.thread_id !== undefined ? "discord" : "slack";
}

function deliveryKey(request: FastifyRequest): string | null {
  const value = request.headers["idempotency-key"];
  if (value === undefined) return null;
  if (typeof value !== "string" || !DELIVERY_KEY.test(value)) throw new WebhookPayloadError("invalid_payload");
  return value;
}

export function webhookUrl(origin: string, issued: Awaited<ReturnType<ChatStore["createWebhook"]>>): WebhookCredentials {
  const credentialPath = `/${issued.webhook.id}/${issued.secret}`;
  return {
    webhook: issued.webhook,
    url: new URL(HOOK_PREFIX + credentialPath, origin).href,
  };
}

export function registerIncomingWebhooks(app: FastifyInstance, store: ChatStore): void {
  app.register(async (hooks) => {
    hooks.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, raw, done) => {
      const fields = new URLSearchParams(String(raw)).getAll("payload");
      if (fields.length !== 1 || !fields[0]) return done(new WebhookPayloadError("invalid_payload"));
      try {
        done(null, JSON.parse(fields[0]));
      } catch {
        done(new WebhookPayloadError("invalid_payload"));
      }
    });

    hooks.setErrorHandler((error, request, reply) => {
      const discord = webhookFormat(request) === "discord";
      const send = (status: number, result: string) => discord
        ? reply.code(status).send({ message: result })
        : reply.code(status).type("text/plain; charset=utf-8").send(result);
      if (error instanceof WebhookPayloadError) return send(400, error.code);
      if (error instanceof RequestError) {
        if (error.statusCode === 403) return send(403, "invalid_token");
        if (error.statusCode === 409) return send(409, error.message === "channel_archived" ? "channel_archived" : "idempotency_conflict");
      }
      if (typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number") {
        if (error.statusCode === 413) return send(413, "msg_too_long");
        if (discord && error.statusCode === 415) return send(415, "unsupported_media_type");
        if (error.statusCode >= 400 && error.statusCode < 500) return send(400, "invalid_payload");
      }
      request.log.error("Incoming webhook delivery failed");
      return send(500, "rollup_error");
    });

    hooks.post<{ Params: HookParameters; Querystring: DiscordQuery }>("/:id/:secret", async (request, reply) => {
      const format = webhookFormat(request);
      if (format === "mixed") throw new WebhookPayloadError("invalid_payload");
      const { wait, thread_id: threadId } = request.query;
      const confirm = wait === "true" || wait === "1";
      if (format === "discord") {
        const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/json") throw new RequestError(415, "unsupported_media_type");
        if (threadId !== undefined || (wait !== undefined && !confirm && wait !== "false" && wait !== "0")) {
          throw new WebhookPayloadError("invalid_payload");
        }
      }

      const { id, secret } = request.params;
      if (!UUID.test(id) || !SECRET.test(secret)) throw new RequestError(403, "invalid_token");
      const normalize = format === "discord" ? normalizeDiscordPayload : normalizeSlackPayload;
      const normalized = normalize(request.body);
      const messageId = await store.postWebhook(id, secret, { ...normalized, deliveryKey: deliveryKey(request) });
      request.log.info({ webhookId: id }, "Incoming webhook accepted");

      if (format === "slack") return reply.type("text/plain; charset=utf-8").send("ok");
      return confirm ? reply.send({ id: messageId, content: normalized.body }) : reply.code(204).send();
    });
  }, { prefix: HOOK_PREFIX });
}
