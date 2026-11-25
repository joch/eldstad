import type { ChatUser } from "@eldstad/protocol";
import { hashPassword } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { SignInCapabilities } from "./sign-in-methods.js";
import { guestInvitePattern, guestVerificationPattern, RequestError, type ChatStore } from "./store.js";

const uuid = { type: "string", format: "uuid" };
const userId = { type: "string", minLength: 1, maxLength: 128 };
const inviteToken = { type: "string", pattern: guestInvitePattern.source };
const email = { type: "string", format: "email", maxLength: 254 };
const object = (properties: object) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

export function registerGuestInviteRoutes(app: FastifyInstance, store: ChatStore, origin: string,
  requireMember: (request: FastifyRequest) => Promise<ChatUser>, capabilities: SignInCapabilities,
  queueVerification?: (email: string, token: string) => void) {
  async function methods() {
    const { googleSignIn, companySso, passwordSignup } = await store.publicSignInMethods(capabilities);
    return { verificationByEmail: Boolean(queueVerification) && passwordSignup, googleSignIn, companySso };
  }

  const base = "/api/chat/channels/:id/guest-access";
  app.get<{ Params: { id: string } }>(base, { schema: { params: object({ id: uuid }) } }, async (request) =>
    store.listChannelGuestAccess((await requireMember(request)).id, request.params.id.toLowerCase()));
  app.post<{ Params: { id: string }; Body: { email: string } }>(base, {
    schema: { params: object({ id: uuid }), body: object({ email }) },
  }, async (request, reply) => {
    const user = await requireMember(request);
    if (!Object.values(await methods()).some(Boolean)) throw new RequestError(409, "Configure email delivery, Google sign-in, or company SSO to verify guest invitations.");
    const { invitation, token } = await store.createChannelGuestInvitation(user.id, request.params.id.toLowerCase(), request.body.email.toLowerCase());
    return reply.code(201).send({ invitation, url: `${origin}/guest-join#${token}` });
  });
  app.delete<{ Params: { id: string; inviteId: string } }>(`${base}/invitations/:inviteId`, {
    schema: { params: object({ id: uuid, inviteId: uuid }) },
  }, async (request, reply) => {
    await store.revokeChannelGuestInvitation((await requireMember(request)).id, request.params.id.toLowerCase(), request.params.inviteId.toLowerCase());
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string; guestId: string } }>(`${base}/members/:guestId`, {
    schema: { params: object({ id: uuid, guestId: userId }) },
  }, async (request, reply) => {
    await store.revokeChannelGuest((await requireMember(request)).id, request.params.id.toLowerCase(), request.params.guestId);
    return reply.code(204).send();
  });

  app.post<{ Body: { token: string } }>("/api/guest/invitation", { schema: { body: object({ token: inviteToken }) } }, async (request) => ({
    ...await store.guestInvitationInfo(request.body.token), ...await methods(),
  }));
  app.post<{ Body: { token: string } }>("/api/guest/signup/request", { schema: { body: object({ token: inviteToken }) } }, async (request, reply) => {
    if (!queueVerification || !(await methods()).verificationByEmail) throw new RequestError(403, "Guest email verification is unavailable.");
    const invite = await store.guestInvitationInfo(request.body.token);
    queueVerification(invite.email, request.body.token);
    return reply.code(202).send();
  });
  app.post<{ Body: { token: string; name: string; password: string } }>("/api/guest/signup/complete", {
    bodyLimit: 2_048, schema: { body: object({ token: { type: "string", pattern: guestVerificationPattern.source },
      name: { type: "string", minLength: 1, maxLength: 80 }, password: { type: "string", minLength: 12, maxLength: 128 } }) },
  }, async (request, reply) => {
    const { token, password } = request.body;
    const name = request.body.name.trim();
    if (!name || /[\p{Cc}\p{Cs}]/u.test(name)) throw new RequestError(400, "Enter a valid name.");
    const result = await store.finishGuestSignup(token, name, await hashPassword(password));
    return reply.code(201).send(result);
  });
}
