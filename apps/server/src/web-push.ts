import { createECDH, ECDH } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ChatPushConfig, ChatPushSubscription, ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { generateRequestDetails } from "web-push";
import { RequestError, type ChatStore, type MentionPushOutcome } from "./store.js";

type VapidDetails = { publicKey: string; privateKey: string; subject: string };
type MentionPushTransport = (subscription: ChatPushSubscription, payload: string, topic: string, signal: AbortSignal) => Promise<MentionPushOutcome>;

const endpointPaths = new Map([
  ["web.push.apple.com", /^\/[\w=-]+$/],
  ["updates.push.services.mozilla.com", /^\/wpush\/v[12]\/[\w=-]+$/],
  ["fcm.googleapis.com", /^\/(?:wp|fcm\/send)\/[\w.=:~-]+$/],
]);

function base64url(value: string, bytes: number) {
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === bytes && decoded.toString("base64url") === value ? decoded : undefined;
}

export function validatePushEndpoint(value: string): string | undefined {
  if (!value.startsWith("https://") || value.length > 2048 || /[\s\\?#]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    const providerPath = endpointPaths.get(url.hostname);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password && providerPath?.test(url.pathname)) {
      return url.href;
    }
  } catch {
    return undefined;
  }
}

export function readPushConfig(env: NodeJS.ProcessEnv): VapidDetails | undefined {
  const publicKey = env.ELDSTAD_PUSH_PUBLIC_KEY?.trim();
  const privateKey = env.ELDSTAD_PUSH_PRIVATE_KEY?.trim();
  const subject = env.ELDSTAD_PUSH_SUBJECT?.trim();
  if (!publicKey && !privateKey && !subject) return undefined;
  if (!publicKey || !privateKey || !subject) {
    throw new Error("Set all three ELDSTAD_PUSH_PUBLIC_KEY, ELDSTAD_PUSH_PRIVATE_KEY, and ELDSTAD_PUSH_SUBJECT settings.");
  }
  try {
    const uri = new URL(subject);
    const validEmail = uri.protocol === "mailto:" && /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/u.test(uri.pathname);
    const validHttps = uri.protocol === "https:" && !uri.username && !uri.password && !uri.hash && uri.hostname.includes(".");
    const privateBytes = base64url(privateKey, 32);
    if ((!validEmail && !validHttps) || !privateBytes) throw new Error();
    const curve = createECDH("prime256v1");
    curve.setPrivateKey(privateBytes);
    if (curve.getPublicKey().toString("base64url") !== publicKey) throw new Error();
    return { publicKey, privateKey, subject };
  } catch {
    throw new Error("Use a matching VAPID key pair and a public HTTPS or mailto contact in the ELDSTAD_PUSH settings.");
  }
}

function validateSubscription(input: ChatPushSubscription): ChatPushSubscription {
  const endpoint = validatePushEndpoint(input.endpoint);
  const publicKey = base64url(input.keys.p256dh, 65);
  if (!endpoint || !publicKey || publicKey[0] !== 4 || !base64url(input.keys.auth, 16)) {
    throw new RequestError(400, "The browser notification subscription is invalid or unsupported.");
  }
  try {
    ECDH.convertKey(publicKey, "prime256v1");
  } catch {
    throw new RequestError(400, "The browser notification subscription is invalid or unsupported.");
  }
  return { endpoint, keys: input.keys };
}

const endpoint = { type: "string", minLength: 1, maxLength: 2048 };
const subscriptionSchema = {
  type: "object", additionalProperties: false, required: ["endpoint", "keys"], properties: {
    endpoint,
    keys: {
      type: "object", additionalProperties: false, required: ["p256dh", "auth"], properties: {
        p256dh: { type: "string", minLength: 87, maxLength: 87 },
        auth: { type: "string", minLength: 22, maxLength: 22 },
      },
    },
  },
};

export function registerPushRoutes(app: FastifyInstance, store: ChatStore, config: VapidDetails | undefined,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>) {
  app.get("/api/push/config", async (request): Promise<ChatPushConfig> => {
    await requireUser(request);
    return { publicKey: config?.publicKey ?? null };
  });

  app.post<{ Body: ChatPushSubscription }>("/api/push/subscriptions", { schema: { body: subscriptionSchema } }, async (request, reply) => {
    const user = await requireUser(request);
    if (!config) throw new RequestError(503, "Push notifications are unavailable on this workspace.");
    await store.subscribePush(user.id, validateSubscription(request.body));
    return reply.code(204).send();
  });

  app.delete<{ Body: { endpoint: string } }>("/api/push/subscriptions", {
    schema: { body: { type: "object", additionalProperties: false, required: ["endpoint"], properties: { endpoint } } },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const currentEndpoint = validatePushEndpoint(request.body.endpoint);
    if (!currentEndpoint) throw new RequestError(400, "The browser notification subscription is invalid or unsupported.");
    await store.unsubscribePush(user.id, currentEndpoint);
    return reply.code(204).send();
  });
}

function webPushTransport(config: VapidDetails): MentionPushTransport {
  return async (subscription, payload, topic, signal) => {
    let details;
    try {
      details = generateRequestDetails(validateSubscription(subscription), payload, {
        vapidDetails: config, contentEncoding: "aes128gcm", TTL: 60, urgency: "normal", topic,
      });
    } catch {
      return "done";
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(details.headers)) headers.set(key, String(value));
    const response = await fetch(details.endpoint, {
      method: details.method,
      headers,
      body: new Uint8Array(details.body),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    void response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 410) return "gone";
    if (response.status === 408 || response.status === 429 || response.status >= 500) return "retry";
    return "done";
  };
}

export async function deliverNextPush(store: ChatStore, transport: MentionPushTransport, signal: AbortSignal): Promise<boolean> {
  const job = await store.claimMentionPush();
  if (!job) return false;
  const delivery = await store.authorizedMentionPush(job);
  let outcome: MentionPushOutcome = "done";
  if (delivery) {
    const payload = JSON.stringify({ url: "/messages/" + job.message_id, ...(delivery.direct && { kind: "direct" }) });
    const topic = job.id.replaceAll("-", "");
    try {
      outcome = await transport(delivery.subscription, payload, topic, signal);
    } catch {
      outcome = "retry";
    }
  }
  await store.finishMentionPush(job, outcome);
  return true;
}

export async function runMentionPushWorker(store: ChatStore, config: VapidDetails, signal: AbortSignal, onFailure: () => void) {
  const transport = webPushTransport(config);
  while (!signal.aborted) {
    let didWork = false;
    try {
      didWork = await deliverNextPush(store, transport, signal);
    } catch {
      if (!signal.aborted) onFailure();
    }
    if (!didWork) await delay(1_000, undefined, { signal }).catch(() => {});
  }
}
