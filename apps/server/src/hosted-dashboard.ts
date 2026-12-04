import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { HostedDashboard } from "./hosted-dashboard-auth.js";
import { hostedDashboardPage, hostedDashboardScript, hostedDashboardStyles } from "./hosted-dashboard-view.js";
import { RelayError, type PushRelayStore } from "./push-relay-service-store.js";

const emailAddress = { type: "string", format: "email", maxLength: 254 };
const password = { type: "string", minLength: 12, maxLength: 128 };
const claimCode = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" };
const fields = (properties: Record<string, object>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

function sendPage(reply: FastifyReply) {
  return reply
    .header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
    .header("Referrer-Policy", "no-referrer")
    .header("X-Content-Type-Options", "nosniff")
    .type("text/html; charset=utf-8")
    .send(hostedDashboardPage);
}

async function sessionResponse(response: Response, reply: FastifyReply) {
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status >= 500) throw new RelayError(503, "The dashboard is temporarily unavailable.");
    if (response.status === 429) throw new RelayError(429, "Try signing in again in a minute.");
    throw new RelayError(401, "The email or password was incorrect, or the session expired.");
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.header("Set-Cookie", cookies);
  await response.body?.cancel();
  return reply.code(204).send();
}

export function registerHostedDashboard(app: FastifyInstance, store: PushRelayStore, dashboard: HostedDashboard,
  requireOperator: (request: FastifyRequest) => void) {
  const { auth } = dashboard;

  function localPost(request: FastifyRequest) {
    if (request.headers.origin !== dashboard.origin) throw new RelayError(403, "Open the Eldstad dashboard to continue.");
    return fromNodeHeaders(request.headers);
  }

  async function session(request: FastifyRequest) {
    return auth.api.getSession({ headers: fromNodeHeaders(request.headers), query: { disableRefresh: true } });
  }

  async function owner(request: FastifyRequest) {
    const active = await session(request);
    if (!active) throw new RelayError(401, "Sign in to the dashboard to continue.");
    return active.user.id;
  }

  async function operator(request: FastifyRequest) {
    const active = await session(request);
    if (!active) throw new RelayError(401, "Sign in to the dashboard to continue.");
    if (active.user.id !== dashboard.operatorUserId) throw new RelayError(403, "Operator access is required.");
    return active.user;
  }

  app.get("/", async (_request, reply) => sendPage(reply));
  app.get("/claim", async (_request, reply) => sendPage(reply));
  app.get("/operator", async (_request, reply) => sendPage(reply));
  app.get("/dashboard.js", async (_request, reply) => reply.header("X-Content-Type-Options", "nosniff")
    .type("text/javascript; charset=utf-8").send(hostedDashboardScript));
  app.get("/dashboard.css", async (_request, reply) => reply.header("X-Content-Type-Options", "nosniff")
    .type("text/css; charset=utf-8").send(hostedDashboardStyles));

  app.post<{ Body: { email: string } }>("/v1/dashboard/invitations", { schema: { body: fields({ email: emailAddress }) } },
    async (request, reply) => {
      requireOperator(request);
      return reply.code(201).send(await dashboard.invite(request.body.email.toLowerCase()));
    });

  app.get("/api/dash/session", async (request) => {
    const active = await session(request);
    if (!active) return { user: null };
    return { user: { email: active.user.email, ...(active.user.id === dashboard.operatorUserId && { canOperate: true }) } };
  });
  app.post<{ Body: { email: string; password: string; inviteCode: string } }>("/api/dash/signup", {
    schema: { body: fields({ email: emailAddress, password, inviteCode: claimCode }) },
  }, async (request, reply) => {
    const headers = localPost(request);
    const { email, password, inviteCode } = request.body;
    return sessionResponse(await dashboard.signUp(email.toLowerCase(), password, inviteCode, headers), reply);
  });
  app.post<{ Body: { email: string; password: string } }>("/api/dash/signin", {
    schema: { body: fields({ email: emailAddress, password }) },
  }, async (request, reply) => {
    const headers = localPost(request);
    const email = request.body.email.toLowerCase();
    dashboard.limitAuth(email);
    return sessionResponse(await auth.api.signInEmail({ body: { email, password: request.body.password }, headers, asResponse: true }), reply);
  });
  app.post("/api/dash/signout", async (request, reply) => {
    return sessionResponse(await auth.api.signOut({ headers: localPost(request), asResponse: true }), reply);
  });

  app.get("/api/dash/instances", async (request) => ({ instances: await store.dashboardInstances(await owner(request)) }));
  app.get("/api/dash/operator/instances", async (request) => {
    await operator(request);
    return store.operatorDashboard();
  });
  for (const action of ["approve", "revoke"] as const) {
    app.post<{ Params: { instanceId: string } }>(`/api/dash/operator/instances/:instanceId/${action}`, {
      schema: { params: fields({ instanceId: { type: "string", format: "uuid" } }), body: fields({}) },
    }, async (request, reply) => {
      localPost(request);
      const actor = await operator(request);
      await store.reviewDashboardInstance(request.params.instanceId, action, actor);
      return reply.code(204).send();
    });
  }
  app.post<{ Body: { code: string } }>("/api/dash/claim/preview", { schema: { body: fields({ code: claimCode }) } }, async (request) => {
    localPost(request);
    await owner(request);
    return store.previewDashboardClaim(request.body.code);
  });
  app.post<{ Body: { code: string } }>("/api/dash/claim", { schema: { body: fields({ code: claimCode }) } }, async (request, reply) => {
    localPost(request);
    await store.claimDashboardInstance(request.body.code, await owner(request));
    return reply.code(204).send();
  });
  app.post<{ Params: { instanceId: string } }>("/api/dash/instances/:instanceId/disconnect", {
    schema: { params: fields({ instanceId: { type: "string", format: "uuid" } }) },
  }, async (request, reply) => {
    localPost(request);
    await store.disconnectDashboardInstance(await owner(request), request.params.instanceId);
    return reply.code(204).send();
  });
}
