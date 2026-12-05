import { createHash, timingSafeEqual } from "node:crypto";
import { communityLinkLimit, communityPolicyTextLimit, maxWorkspaceInviteDays, maxWorkspaceInviteJoins, maxWorkspaceSignupDomains } from "@eldstad/protocol";
import type { ChatUser, CommunityPolicyKind, UpdateWorkspaceSettingsInput, WorkspaceCommunityJoinSettings, WorkspaceInviteInput, WorkspaceInviteResponse, WorkspaceRole, WorkspaceSignupMode } from "@eldstad/protocol";
import { hashPassword } from "better-auth/crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { maxRasterImageBytes, rasterImageContentType, rawImageContentType, sendRasterImage } from "./raster-image.js";
import { RequestError, type ChatStore } from "./store.js";
import { registerWorkspaceEmojiRoutes } from "./workspace-emoji.js";
import { registerWorkspaceRoleRoutes } from "./workspace-roles.js";
import { signInMethods, type SignInCapabilities, type SignInMethods } from "./sign-in-methods.js";
import { normalizeSignupDomain } from "./signup-domains.js";
import type { SignupChallenge } from "./signup-challenge.js";
import type { createWorkspaceInvitationMailer } from "./password-reset-mail.js";
import type { WorkspacePushRelay } from "./workspace-push-relay.js";

type JoinInput = { token: string; name: string; email: string; password: string };
type SetupInput = JoinInput & { workspaceName: string };
type PasswordResetInput = Pick<JoinInput, "token" | "password">;
type WorkspaceConfig = { demo: boolean; origin: string; setupToken?: string; signupChallenge?: SignupChallenge };
type MemberParams = { memberId: string };
type MemberRoleInput = { role: WorkspaceRole };
type SignupRequest = { email: string; inviteToken?: string; challengeToken?: string };
type SignupCompletion = Omit<JoinInput, "email">;
type InviteLinkInput = { expiresInDays: number; maxJoins: number };

const name = { type: "string", minLength: 1, maxLength: 80 };
const email = { type: "string", maxLength: 254, format: "email" };
const uuid = { type: "string", format: "uuid" };
const workspaceLogoPath = "/api/workspace/logo";
const communityJoinPath = "/api/workspace/community-join";
const maxConcurrentLogoUploads = 8;
const memberId = { type: "string", minLength: 1, maxLength: 128 };
const account = {
  token: { type: "string", minLength: 1, maxLength: 256 },
  name,
  email,
  password: { type: "string", minLength: 12, maxLength: 128 },
};
const object = (properties: object) => ({
  type: "object", additionalProperties: false, required: Object.keys(properties), properties,
});
const inviteUnavailable = () => new RequestError(404, "This invitation is unavailable.");

function validName(value: string, error: string) {
  const trimmed = value.trim();
  if (!trimmed || /[\p{Cc}\p{Cs}]/u.test(trimmed)) throw new RequestError(400, error);
  return trimmed;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  store: ChatStore,
  config: WorkspaceConfig,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  signInCapabilities: SignInCapabilities,
  queuePasswordResetEmail?: (email: string) => void,
  queueSignupEmail?: (email: string, inviteToken?: string) => void,
  smtpInvite?: ReturnType<typeof createWorkspaceInvitationMailer>,
  dash?: WorkspacePushRelay,
) {
  const setupDigest = config.setupToken && digest(config.setupToken);

  function requirePrivateWorkspace() {
    if (config.demo) throw new RequestError(404, "This action is unavailable in demo mode.");
  }

  async function requirePrivateUser(request: FastifyRequest) {
    const user = await requireUser(request);
    requirePrivateWorkspace();
    return user;
  }

  registerWorkspaceRoleRoutes(app, store, requirePrivateUser);
  registerWorkspaceEmojiRoutes(app, store, requireUser);

  app.get("/api/workspace/sign-in-policy", async (request) =>
    store.workspaceSignInPolicy((await requirePrivateUser(request)).id, signInCapabilities));
  app.patch<{ Body: SignInMethods }>("/api/workspace/sign-in-policy", {
    schema: { body: object(Object.fromEntries(signInMethods.map((method) => [method, { type: "boolean" }]))) },
  }, async (request) => store.updateWorkspaceSignInPolicy((await requirePrivateUser(request)).id, request.body, signInCapabilities));

  async function signupMethods() {
    const { passwordSignup, googleSignIn, companySso } = await store.publicSignInMethods(signInCapabilities);
    return { emailConfigured: passwordSignup && Boolean(queueSignupEmail), googleConfigured: googleSignIn,
      companySsoConfigured: Boolean(companySso) };
  }

  app.post<{ Body: { token?: string } }>(communityJoinPath, {
    bodyLimit: 1_024,
    schema: { body: { type: "object", additionalProperties: false, properties: {
      token: { type: "string", pattern: "^eld_(?:inv|link|verify)_[A-Za-z0-9_-]{43}$" },
    } } },
  }, async (request, reply) => {
    const { token } = request.body;
    const page = config.demo ? undefined : await store.communityJoinPage(token);
    const available = page && (token || Object.values(await signupMethods()).some(Boolean));
    return reply.header("Cache-Control", "no-store").send(available ? { page } : {});
  });
  app.get(`${communityJoinPath}/settings`, async (request, reply) => {
    const user = await requirePrivateUser(request);
    return reply.header("Cache-Control", "no-store").send(await store.communityJoinLinks(user.id));
  });
  const joinLink = { type: "string", maxLength: communityLinkLimit };
  const policyText = { type: "string", maxLength: communityPolicyTextLimit };
  app.put<{ Body: WorkspaceCommunityJoinSettings }>(`${communityJoinPath}/settings`, {
    bodyLimit: 192 * 1024,
    schema: { body: { type: "object", additionalProperties: false,
      properties: { rulesUrl: joinLink, privacyUrl: joinLink, abuseContactUrl: joinLink, rulesText: policyText, privacyText: policyText } } },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    return reply.header("Cache-Control", "no-store").send(await store.updateCommunityJoinLinks(user.id, request.body));
  });
  app.get<{ Params: { kind: CommunityPolicyKind } }>(`${communityJoinPath}/policies/:kind`, {
    schema: { params: object({ kind: { type: "string", enum: ["rules", "privacy"] } }) },
  }, async (request, reply) => {
    const page = config.demo ? undefined : await store.communityPolicyPage(request.params.kind);
    reply.header("Cache-Control", "no-store");
    return page ? reply.send(page) : reply.code(404).send({ message: "This community policy is unavailable." });
  });

  app.post<{ Body: SetupInput }>("/api/workspace/setup", {
    schema: { body: object({ ...account, workspaceName: name }) },
  }, async (request, reply) => {
    requirePrivateWorkspace();
    if (!await store.needsWorkspaceSetup()) throw new RequestError(409, "This workspace is already set up.");
    if (!setupDigest || !timingSafeEqual(setupDigest, digest(request.body.token))) {
      throw new RequestError(404, "The setup token is invalid or unavailable.");
    }
    const workspaceName = validName(request.body.workspaceName, "Enter a valid workspace name.");
    const ownerName = validName(request.body.name, "Enter a valid name.");
    await store.setupWorkspace({
      workspaceName, name: ownerName, email: request.body.email.toLowerCase(),
      passwordHash: await hashPassword(request.body.password),
    });
    return reply.code(201).send({ created: true });
  });

  app.post<{ Body: JoinInput }>("/api/workspace/join", {
    schema: { body: object(account) },
  }, async (request, reply) => {
    requirePrivateWorkspace();
    const { token, email, password } = request.body;
    const address = email.toLowerCase();
    const memberName = validName(request.body.name, "Enter a valid name.");
    if (!await store.canAcceptWorkspaceInvite(token, address)) throw inviteUnavailable();
    await store.acceptWorkspaceInvite({ token, name: memberName, email: address, passwordHash: await hashPassword(password) });
    return reply.code(201).send({ created: true });
  });

  app.post<{ Body: SignupRequest }>("/api/workspace/signup/request", {
    bodyLimit: 4_096,
    schema: { body: { type: "object", additionalProperties: false, required: ["email"], properties: {
      email, inviteToken: { type: "string", pattern: "^eld_link_[A-Za-z0-9_-]{43}$" },
      challengeToken: { type: "string", minLength: 1, maxLength: 2048 },
    } } },
    onResponse: (request, reply, done) => {
      if (reply.statusCode === 202) queueSignupEmail?.(request.body.email.toLowerCase(), request.body.inviteToken);
      done();
    },
  }, async (request, reply) => {
    requirePrivateWorkspace();
    if (!(await store.publicSignInMethods(signInCapabilities)).passwordSignup) throw new RequestError(403, "Password sign-up is disabled for the workspace.");
    if (!queueSignupEmail) throw new RequestError(404, "Email sign-up is unavailable.");
    await store.requireWorkspaceSignupEmail(request.body.email, request.body.inviteToken);
    await config.signupChallenge?.verify(request.body.challengeToken);
    return reply.code(202).send();
  });

  app.post<{ Body: SignupCompletion }>("/api/workspace/signup/complete", {
    bodyLimit: 2_048,
    schema: { body: object({ token: account.token, name, password: account.password }) },
  }, async (request, reply) => {
    requirePrivateWorkspace();
    if (!(await store.publicSignInMethods(signInCapabilities)).passwordSignup) throw new RequestError(403, "Password sign-up is disabled for the workspace.");
    const { token, password } = request.body;
    const memberName = validName(request.body.name, "Enter a valid name.");
    if (!await store.canFinishWorkspaceSignup(token)) {
      throw new RequestError(404, "This verification link is unavailable or has expired.");
    }
    const result = await store.finishWorkspaceSignup({ token, name: memberName, passwordHash: await hashPassword(password) });
    return reply.code(201).send(result);
  });

  app.post<{ Body: PasswordResetInput }>("/api/workspace/password-reset", {
    bodyLimit: 2_048,
    schema: { body: object({ token: account.token, password: account.password }) },
  }, async (request, reply) => {
    requirePrivateWorkspace();
    if (!await store.allowsSignInMethod("password")) throw new RequestError(403, "Password sign-in is disabled for the workspace.");
    const { token, password } = request.body;
    if (password.length > account.password.maxLength) {
      throw new RequestError(400, "Use a password with 12 to 128 characters.");
    }
    if (!await store.consumePasswordReset(token, password)) {
      throw new RequestError(400, "This password reset link is invalid or has expired.");
    }
    return reply.code(204).send();
  });

  app.post<{ Body: { email: string } }>("/api/workspace/password-reset/request", {
    schema: { body: object({ email }) },
    onResponse: (request, reply, done) => {
      if (reply.statusCode === 202) queuePasswordResetEmail?.(request.body.email.toLowerCase());
      done();
    },
  }, async (_request, reply) => {
    requirePrivateWorkspace();
    if (!await store.allowsSignInMethod("password")) throw new RequestError(403, "Password sign-in is disabled for the workspace.");
    if (!queuePasswordResetEmail) throw new RequestError(404, "Email password reset is unavailable.");
    return reply.code(202).send();
  });

  app.get("/api/workspace/settings", async (request) => store.getWorkspaceSettings((await requirePrivateUser(request)).id));
  app.patch<{ Body: UpdateWorkspaceSettingsInput }>("/api/workspace/settings", {
    schema: { body: {
      type: "object", additionalProperties: false, required: ["name", "defaultChannelId"],
      properties: {
        name, defaultChannelId: uuid,
        channelCreationPolicy: { type: "string", enum: ["everyone", "admins", "owners"] },
        communityMode: { type: "boolean" },
        communityChannelAgentsEnabled: { type: "boolean" },
      },
    } },
  }, async (request) => {
    const user = await requirePrivateUser(request);
    return store.updateWorkspaceSettings(user.id, {
      name: validName(request.body.name, "Enter a valid workspace name."),
      defaultChannelId: request.body.defaultChannelId.toLowerCase(),
      channelCreationPolicy: request.body.channelCreationPolicy,
      communityMode: request.body.communityMode,
      communityChannelAgentsEnabled: request.body.communityChannelAgentsEnabled,
    });
  });

  app.register(async (uploads) => {
    const authors = new WeakMap<FastifyRequest, string>();
    let inFlight = 0;
    uploads.addContentTypeParser(rawImageContentType, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    uploads.put<{ Body: Buffer }>(workspaceLogoPath, {
      bodyLimit: maxRasterImageBytes,
      onRequest: async (request, reply) => {
        const { id } = await requirePrivateUser(request);
        await store.checkWorkspaceLogoUpload(id);
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== rawImageContentType) {
          throw new RequestError(415, "Use application/octet-stream for logo upload.");
        }
        if (inFlight >= maxConcurrentLogoUploads) throw new RequestError(503, "Logo uploads are busy. Try again shortly.");
        if (reply.raw.destroyed) return;
        inFlight++;
        reply.raw.once("close", () => { inFlight--; });
        authors.set(request, id);
      },
    }, async (request) => {
      const id = authors.get(request);
      if (!id) throw new RequestError(401, "Sign in to continue.");
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new RequestError(400, "Choose an image to upload.");
      return store.setWorkspaceLogo(id, { bytes, contentType: rasterImageContentType(bytes) });
    });
  });

  app.delete(workspaceLogoPath, async (request) => store.setWorkspaceLogo((await requirePrivateUser(request)).id, null));
  app.get<{ Params: { id: string } }>(`${workspaceLogoPath}/:id`, { schema: { params: object({ id: uuid }) } }, async (request, reply) => {
    const { id } = await requireUser(request);
    return sendRasterImage(reply, await store.workspaceLogo(id, request.params.id.toLowerCase()));
  });

  app.get("/api/workspace/members", async (request) => store.listWorkspaceMembers((await requirePrivateUser(request)).id));
  app.get("/api/workspace/joining", async (request) => {
    const joining = await store.getWorkspaceJoining((await requirePrivateUser(request)).id);
    const { emailConfigured, googleConfigured, companySsoConfigured } = await signupMethods();
    return { ...joining, emailConfigured, ...(googleConfigured && { googleConfigured }), ...(companySsoConfigured && { companySsoConfigured }) };
  });
  app.patch<{ Body: { mode: WorkspaceSignupMode; allowedDomains?: string[] } }>("/api/workspace/joining", {
    schema: { body: { type: "object", additionalProperties: false, required: ["mode"], properties: {
      mode: { type: "string", enum: ["invite", "open", "domains"] },
      allowedDomains: { type: "array", maxItems: maxWorkspaceSignupDomains, items: { type: "string", minLength: 1, maxLength: 253 } },
    } } },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    const { mode } = request.body;
    const domains = request.body.allowedDomains?.map((input) => {
      const domain = normalizeSignupDomain(input);
      if (!domain) throw new RequestError(400, "Enter domain names such as example.com.");
      return domain;
    });
    if (mode !== "invite" && !Object.values(await signupMethods()).some(Boolean)) {
      throw new RequestError(409, "Configure verification email, Google, or company sign-in before enabling self-service signup.");
    }
    await store.updateWorkspaceJoining(user.id, mode, domains && [...new Set(domains)]);
    return reply.code(204).send();
  });
  app.patch<{ Body: { channelId: string | null } }>("/api/workspace/join-announcements", {
    schema: { body: object({ channelId: { ...uuid, type: ["string", "null"] } }) },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    await store.setJoinAnnouncementChannel(user.id, request.body.channelId?.toLowerCase() ?? null);
    return reply.code(204).send();
  });
  app.post<{ Body: InviteLinkInput }>("/api/workspace/invite-links", {
    schema: { body: object({
      expiresInDays: { type: "integer", minimum: 1, maximum: maxWorkspaceInviteDays },
      maxJoins: { type: "integer", minimum: 1, maximum: maxWorkspaceInviteJoins },
    }) },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    if (!Object.values(await signupMethods()).some(Boolean)) {
      throw new RequestError(409, "Configure verification email, Google, or company sign-in before creating invite links.");
    }
    const { link, token } = await store.createWorkspaceInviteLink(user.id, request.body);
    return reply.code(201).send({ link, url: `${config.origin}/join#${token}` });
  });
  app.delete<{ Params: { inviteId: string } }>("/api/workspace/invite-links/:inviteId", {
    schema: { params: object({ inviteId: uuid }) },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    await store.revokeWorkspaceInviteLink(user.id, request.params.inviteId.toLowerCase());
    return reply.code(204).send();
  });
  app.get("/api/workspace/invite-email", async (request, reply) => {
    const workspaceId = await store.workspaceInviteScope((await requirePrivateUser(request)).id);
    const available = Boolean(smtpInvite || await dash?.invitationEmailAvailable(workspaceId));
    return reply.header("Cache-Control", "no-store").send({ available });
  });

  app.post<{ Body: WorkspaceInviteInput }>("/api/workspace/invites", {
    schema: { body: { type: "object", additionalProperties: false, required: ["email"],
      properties: { email, sendEmail: { type: "boolean" } } } },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    const { email, sendEmail } = request.body;
    const { invite, token, workspaceId, smtpReserved } = await store.createWorkspaceInvite(user.id, email, Boolean(sendEmail && smtpInvite));
    const result: WorkspaceInviteResponse = { invite, url: `${config.origin}/join#${token}` };
    if (sendEmail) {
      if (smtpInvite) result.emailDelivery = smtpReserved ? await smtpInvite(invite.email, result.url) : "limited";
      else result.emailDelivery = await dash?.sendInvitationEmail(workspaceId, {
        inviteId: invite.id, email: invite.email, token, expiresAt: invite.expiresAt,
      }) ?? "unavailable";
    }
    return reply.code(201).header("Cache-Control", "no-store").send(result);
  });

  app.delete<{ Params: { inviteId: string } }>("/api/workspace/invites/:inviteId", {
    schema: { params: object({ inviteId: uuid }) },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    await store.cancelWorkspaceInvite(user.id, request.params.inviteId.toLowerCase());
    return reply.code(204).send();
  });
  app.patch<{ Params: MemberParams; Body: MemberRoleInput }>("/api/workspace/members/:memberId/role", {
    schema: { params: object({ memberId }), body: object({ role: { type: "string", enum: ["owner", "admin", "member"] } }) },
  }, async (request) => {
    const user = await requirePrivateUser(request);
    return { member: await store.updateWorkspaceMemberRole(user.id, request.params.memberId, request.body.role) };
  });
  app.delete<{ Params: MemberParams }>("/api/workspace/members/:memberId", {
    schema: { params: object({ memberId }) },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    await store.revokeWorkspaceMember(user.id, request.params.memberId);
    return reply.code(204).send();
  });
}
