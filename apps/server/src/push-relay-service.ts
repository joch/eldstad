import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyRequest } from "fastify";
import type { NativePushTransport } from "./apns.js";
import { registerHostedDashboard } from "./hosted-dashboard.js";
import type { HostedDashboard } from "./hosted-dashboard-auth.js";
import { PushRelayStore, RelayError } from "./push-relay-service-store.js";

type Instance = { instanceId: string };
type Registration = { registrationId: string };
type Preview = { ephemeralKey: string; box: string };
type Delivery = {
  registrationId: string;
  eventId: string;
  reference: string;
  expiresAt: string;
  preview?: Preview;
};

const uuid = { type: "string", pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" };
const secret = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" };
const fields = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const instanceParams = fields({ instanceId: uuid });
const registrationParams = fields({ registrationId: uuid });
const instanceRegistrationParams = fields({ instanceId: uuid, registrationId: uuid });
const deliveryBody = fields({
  registrationId: uuid, eventId: uuid, reference: uuid, expiresAt: { type: "string", format: "date-time", maxLength: 40 },
  preview: fields({ ephemeralKey: secret, box: { type: "string", pattern: "^[A-Za-z0-9_-]+$", minLength: 38, maxLength: 3700 } }),
}, ["registrationId", "eventId", "reference", "expiresAt"]);

function decodeSecret(value: string) {
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === value ? bytes : null;
}

function bearer(request: FastifyRequest): string {
  const value = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!value || !decodeSecret(value)) throw new RelayError(401, "A push relay credential is required.");
  return value;
}

function checkOperator(request: FastifyRequest, operatorSecret: Buffer): void {
  const token = Buffer.from(bearer(request), "base64url");
  if (!timingSafeEqual(token, operatorSecret)) throw new RelayError(403, "Operator access is required.");
}

function canonicalOrigin(raw: string): string {
  const origin = URL.parse(raw);
  if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
    throw new RelayError(400, "A workspace origin is required.");
  }
  // The relay treats the enrolled origin as metadata and never connects to it.
  return origin.origin;
}

function validatesPreview(preview: Preview): boolean {
  const ciphertext = Buffer.from(preview.box, "base64url");
  return Boolean(decodeSecret(preview.ephemeralKey)) && ciphertext.length >= 28 && ciphertext.toString("base64url") === preview.box;
}

export function createPushRelayService(store: PushRelayStore, send: NativePushTransport, operatorSecret: Buffer,
  onFailure: () => void = () => {}, dashboard?: HostedDashboard) {
  if (operatorSecret.length !== 32) throw new Error("The relay operator credential must contain 32 bytes.");
  const app = Fastify({
    logger: false, bodyLimit: 8192, requestTimeout: 10_000,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  let runningDeliveries = 0;
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RelayError) return reply.code(error.statusCode).send({ message: error.message });
    const statusCode = error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode : 500;
    if (statusCode < 500) return reply.code(statusCode).send({ message: "Invalid push relay request." });
    onFailure();
    return reply.code(500).send({ message: "Push relay request failed." });
  });

  app.get("/healthz", async (_request, reply) => {
    try { await store.ready(); } catch { return reply.code(503).send({ ready: false }); }
    return { ready: true };
  });
  if (dashboard) {
    registerHostedDashboard(app, store, dashboard, (request) => checkOperator(request, operatorSecret));
    app.post<{ Params: Instance }>("/v1/instances/:instanceId/dashboard-claim", {
      schema: { params: instanceParams, body: fields({}) },
    }, async (request) => store.createDashboardClaim(request.params.instanceId, bearer(request)));
  }
  app.get("/v1/enrollments", async (request) => {
    checkOperator(request, operatorSecret);
    return { enrollments: await store.pendingEnrollments() };
  });
  app.put<{ Params: Instance; Body: { origin: string } }>("/v1/instances/:instanceId", {
    schema: { params: instanceParams, body: fields({ origin: { type: "string", maxLength: 512 } }) },
  }, async (request) => ({
    status: await store.enroll(request.params.instanceId, bearer(request), canonicalOrigin(request.body.origin)),
  }));
  app.get<{ Params: Instance }>("/v1/instances/:instanceId", {
    schema: { params: instanceParams },
  }, async (request) => ({ status: await store.status(request.params.instanceId, bearer(request)) }));
  app.delete<{ Params: Instance }>("/v1/instances/:instanceId", {
    schema: { params: instanceParams },
  }, async (request) => ({ status: await store.disconnect(request.params.instanceId, bearer(request)) }));
  app.post<{ Params: Instance }>("/v1/instances/:instanceId/approve", {
    schema: { params: instanceParams },
  }, async (request) => {
    checkOperator(request, operatorSecret);
    return { status: await store.approve(request.params.instanceId) };
  });
  app.post<{ Params: Instance }>("/v1/instances/:instanceId/revoke", {
    schema: { params: instanceParams },
  }, async (request) => {
    checkOperator(request, operatorSecret);
    return { status: await store.disconnect(request.params.instanceId) };
  });
  app.post<{ Params: Instance }>("/v1/instances/:instanceId/pairings", {
    schema: { params: instanceParams, body: fields({}) },
  }, async (request) => store.makePairing(request.params.instanceId, bearer(request)));

  app.post<{ Body: { ticket: string; token: string; workspaceId: string } }>("/v1/pairings/redeem", {
    schema: { body: fields({ ticket: secret, token: { type: "string", pattern: "^(?:[A-Fa-f0-9]{2}){16,128}$" }, workspaceId: uuid }) },
  }, async ({ body }) => store.redeem(body.ticket, body.token.toLowerCase(), body.workspaceId));

  app.post<{ Params: Instance & Registration; Body: { ticket: string; workspaceId: string } }>(
    "/v1/instances/:instanceId/registrations/:registrationId/activate",
    { schema: { params: instanceRegistrationParams, body: fields({ ticket: secret, workspaceId: uuid }) } },
    async (request, reply) => {
      const { instanceId, registrationId } = request.params;
      await store.activate(instanceId, bearer(request), registrationId, request.body.ticket, request.body.workspaceId);
      return reply.code(204).send();
    },
  );
  app.delete<{ Params: Instance & Registration }>("/v1/instances/:instanceId/registrations/:registrationId", {
    schema: { params: instanceRegistrationParams },
  }, async (request, reply) => {
    await store.revokeByInstance(request.params.instanceId, bearer(request), request.params.registrationId);
    return reply.code(204).send();
  });
  app.delete<{ Params: Registration }>("/v1/registrations/:registrationId", {
    schema: { params: registrationParams },
  }, async (request, reply) => {
    await store.revokeByDevice(request.params.registrationId, bearer(request));
    return reply.code(204).send();
  });

  app.post<{ Params: Instance; Body: Delivery }>("/v1/instances/:instanceId/deliveries", {
    schema: { params: instanceParams, body: deliveryBody },
  }, async (request) => {
    const credential = bearer(request);
    const { reference, preview, registrationId, eventId } = request.body;
    if (preview && !validatesPreview(preview)) throw new RelayError(400, "Encrypted preview is invalid.");
    if (runningDeliveries >= 32) return { outcome: "retry" };
    runningDeliveries += 1;
    try {
      const expiresAt = new Date(request.body.expiresAt);
      if (!Number.isFinite(expiresAt.getTime())) throw new RelayError(400, "Notification expiry is invalid.");
      const attempt = await store.reserveDelivery(request.params.instanceId, credential, { registrationId, eventId, reference, expiresAt });
      if (attempt.kind !== "send") return { outcome: attempt.kind };
      const payload = JSON.stringify({
        aps: { alert: { title: "Eldstad", body: "You were mentioned in Eldstad." }, sound: "default",
          ...(preview && { "mutable-content": 1 }) },
        workspaceId: attempt.workspaceId,
        reference,
        ...(preview && { preview }),
      });
      let outcome;
      try {
        outcome = await send(attempt.token, payload, attempt.appleId, AbortSignal.timeout(6_000), expiresAt.getTime());
      } catch {
        onFailure();
        outcome = "retry" as const;
      }
      await store.finishDelivery(registrationId, eventId, attempt.claimId, outcome);
      return { outcome };
    } finally {
      runningDeliveries -= 1;
    }
  });
  return app;
}

export function decodePushRelaySecret(value: string): Buffer {
  const bytes = decodeSecret(value.trim());
  if (!bytes) throw new Error("A push relay secret must be a base64url-encoded 32-byte value.");
  return bytes;
}
