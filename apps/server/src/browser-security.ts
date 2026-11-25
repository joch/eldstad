import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RequestError, type ChatStore } from "./store.js";

type BrowserSession = { id: string; userId: string };
type RequireSession = (request: FastifyRequest) => Promise<BrowserSession>;
type AuthHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const id = { type: "string", minLength: 1, maxLength: 128 };
const name = { type: "string", maxLength: 80 };
const credential = { type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 2048 } } };
const body = (properties: object, required: string[]) => ({
  type: "object", properties, required, additionalProperties: false,
});

export function registerBrowserSecurity(app: FastifyInstance, store: ChatStore, requireSession: RequireSession,
  authHandler: AuthHandler, { passkeys, google }: { passkeys: boolean; google: boolean }) {
  app.get("/api/auth/sessions", async (request) => {
    const session = await requireSession(request);
    return { sessions: await store.listBrowserSessions(session.userId, session.id) };
  });
  app.post<{ Body: { id: string } }>("/api/auth/sessions/revoke", {
    schema: { body: body({ id }, ["id"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    if (request.body.id === session.id) throw new RequestError(400, "Use Sign out to end this session.");
    await store.revokeBrowserSessions(session.userId, session.id, request.body.id);
    return reply.code(204).send();
  });
  app.post("/api/auth/sessions/revoke-others", { schema: { body: body({}, []) } }, async (request, reply) => {
    const session = await requireSession(request);
    await store.revokeBrowserSessions(session.userId, session.id);
    return reply.code(204).send();
  });

  if (!passkeys) return;
  const passkey = "/api/auth/passkey";
  const signedIn = async (request: FastifyRequest, reply: FastifyReply) => {
    await requireSession(request);
    return authHandler(request, reply);
  };
  app.get(`${passkey}/generate-register-options`, {
    schema: { querystring: { type: "object", properties: { name } } },
  }, signedIn);
  app.post(`${passkey}/verify-registration`, {
    schema: { body: body({ response: credential, name }, ["response"]) },
  }, signedIn);
  app.get(`${passkey}/generate-authenticate-options`, authHandler);
  app.post(`${passkey}/verify-authentication`, {
    schema: { body: body({ response: credential }, ["response"]) },
  }, authHandler);
  app.get(`${passkey}/list-user-passkeys`, signedIn);
  app.post(`${passkey}/update-passkey`, {
    schema: { body: body({ id, name }, ["id", "name"]) },
  }, signedIn);
  app.post<{ Body: { id: string } }>(`${passkey}/delete-passkey`, {
    schema: { body: body({ id }, ["id"]) },
  }, async (request, reply) => {
    const session = await requireSession(request);
    try {
      await store.removeBrowserPasskey(session.userId, request.body.id, google);
    } catch (error) {
      if (!(error instanceof RequestError) || error.statusCode !== 409) throw error;
      return reply.code(409).send({ code: "LAST_SIGN_IN_METHOD", message: error.message });
    }
    return reply.send({ status: true });
  });
}
