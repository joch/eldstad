import type { WebhookCredentials } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { normalizeSlackPayload, SlackPayloadError } from "./slack.js";
import { type ChatStore, RequestError } from "./store.js";

const HOOK_PREFIX = "/api/hooks";
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const DELIVERY_KEY = /^[\x21-\x7e]{1,128}$/;

type HookParameters = { id: string; secret: string };

function deliveryKey(request: FastifyRequest): string | null {
  const value = request.headers["idempotency-key"];
  if (value === undefined) return null;
  if (typeof value !== "string" || !DELIVERY_KEY.test(value)) throw new SlackPayloadError("invalid_payload");
  return value;
}

export function webhookUrl(origin: string, issued: Awaited<ReturnType<ChatStore["createWebhook"]>>): WebhookCredentials {
  return { webhook: issued.webhook, url: new URL(`${HOOK_PREFIX}/${issued.webhook.id}/${issued.secret}`, origin).href };
}

export function registerIncomingWebhooks(app: FastifyInstance, store: ChatStore): void {
  app.register(async (hooks) => {
    hooks.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, raw, done) => {
      const fields = new URLSearchParams(String(raw)).getAll("payload");
      if (fields.length !== 1 || !fields[0]) return done(new SlackPayloadError("invalid_payload"));
      try {
        done(null, JSON.parse(fields[0]));
      } catch {
        done(new SlackPayloadError("invalid_payload"));
      }
    });

    hooks.setErrorHandler((error, request, reply) => {
      const send = (status: number, result: string) => reply.code(status).type("text/plain; charset=utf-8").send(result);
      if (error instanceof SlackPayloadError) return send(400, error.code);
      if (error instanceof RequestError) {
        if (error.statusCode === 403) return send(403, "invalid_token");
        if (error.statusCode === 409) return send(409, "idempotency_conflict");
      }
      if (typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number") {
        if (error.statusCode === 413) return send(413, "msg_too_long");
        if (error.statusCode >= 400 && error.statusCode < 500) return send(400, "invalid_payload");
      }
      request.log.error("Incoming webhook delivery failed");
      return send(500, "rollup_error");
    });

    hooks.post<{ Params: HookParameters }>("/:id/:secret", async (request, reply) => {
      const { id, secret } = request.params;
      if (!UUID.test(id) || !SECRET.test(secret)) throw new RequestError(403, "invalid_token");
      const normalized = normalizeSlackPayload(request.body);
      await store.postWebhook(id, secret, { ...normalized, deliveryKey: deliveryKey(request) });
      request.log.info({ webhookId: id }, "Incoming webhook accepted");
      return reply.type("text/plain; charset=utf-8").send("ok");
    });
  }, { prefix: HOOK_PREFIX });
}
