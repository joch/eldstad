import { profileFieldLimits, type ChatUser, type ProfileDetails } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { maxRasterImageBytes, rasterImageContentType, rawImageContentType, sendRasterImage } from "./raster-image.js";
import { RequestError, type ChatStore } from "./store.js";

const maxConcurrentUploads = 8;
const agentAvatarPath = "/api/workspace/built-in-agent/:agentId/avatar";
const agentAvatarParams = { type: "object", required: ["agentId"], properties: { agentId: { type: "string", format: "uuid" } } };
const profileFields = Object.keys(profileFieldLimits) as Array<keyof ProfileDetails>;
const profileDetailsSchema = {
  type: "object", additionalProperties: false, required: profileFields,
  properties: Object.fromEntries(profileFields.map((field) => [field, { type: "string", maxLength: profileFieldLimits[field] }])),
};
const profileEmail = z.email();
const profilePhone = /^\+?[0-9(). /-]*[0-9][0-9(). /-]*(?: *(?:x|ext\.?) *[0-9]+)?$/i;
const invalidProfileText = /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u;

function normalizeProfileDetails(input: ProfileDetails): ProfileDetails {
  const details = { ...input };
  for (const field of profileFields) {
    const about = field === "about";
    const value = (about ? input[field].replace(/\r\n?/g, "\n") : input[field]).trim();
    if (invalidProfileText.test(about ? value.replace(/[\n\t]/g, "") : value)) {
      throw new RequestError(400, "Enter valid profile text.");
    }
    details[field] = value;
  }
  if (details.email && !profileEmail.safeParse(details.email).success) throw new RequestError(400, "Enter a valid email address.");
  if (details.phone && !profilePhone.test(details.phone)) throw new RequestError(400, "Enter a valid phone number.");
  return details;
}

export function registerProfileRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
  currentUser: (request: FastifyRequest) => Promise<ChatUser | null>,
) {
  app.get<{ Params: { id: string } }>("/api/profile/members/:id", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 128 } } } },
  }, async (request) => ({ profile: await store.getMemberProfile((await requireUser(request)).id, request.params.id) }));

  app.put<{ Body: ProfileDetails }>("/api/profile/details", { schema: { body: profileDetailsSchema } }, async (request) => {
    const { id } = await requireUser(request);
    return { profile: await store.setMemberProfileDetails(id, normalizeProfileDetails(request.body)) };
  });

  app.patch<{ Body: { name: string } }>("/api/profile", {
    schema: { body: {
      type: "object", required: ["name"], additionalProperties: false,
      properties: { name: { type: "string", minLength: 1, maxLength: 80 } },
    } },
  }, async (request) => {
    const { id } = await requireUser(request);
    const name = request.body.name.trim();
    if (!name || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
      throw new RequestError(400, "Enter a valid display name.");
    }
    return { user: await store.updateProfile(id, { name }) };
  });

  app.register(async (uploads) => {
    const authors = new WeakMap<FastifyRequest, string>();
    let inFlight = 0;
    uploads.addContentTypeParser(rawImageContentType, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    for (const agent of [false, true]) {
      uploads.put<{ Body: Buffer; Params: { agentId: string } }>(agent ? agentAvatarPath : "/api/profile/avatar", {
        bodyLimit: maxRasterImageBytes,
        ...(agent && { schema: { params: agentAvatarParams } }),
        onRequest: async (request, reply) => {
          const { id } = await requireUser(request);
          if (agent) await store.requireAiProviderAdmin(id);
          if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== rawImageContentType) {
            throw new RequestError(415, "Use application/octet-stream for avatar upload.");
          }
          if (inFlight >= maxConcurrentUploads) throw new RequestError(503, "Avatar uploads are busy. Try again shortly.");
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
        const avatar = { bytes, contentType: rasterImageContentType(bytes) };
        if (agent) return store.setBuiltInAgentAvatar(id, request.params.agentId.toLowerCase(), avatar);
        return { user: await store.updateProfile(id, { avatar }) };
      });
    }
  });

  app.delete("/api/profile/avatar", async (request) => ({
    user: await store.updateProfile((await requireUser(request)).id, { avatar: null }),
  }));
  app.delete<{ Params: { agentId: string } }>(agentAvatarPath, { schema: { params: agentAvatarParams } }, async (request) => (
    store.setBuiltInAgentAvatar((await requireUser(request)).id, request.params.agentId.toLowerCase(), null)
  ));
  app.get<{ Params: { id: string } }>("/api/profile/avatars/:id", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    const user = await currentUser(request);
    if (!user) throw new RequestError(401, "Sign in to continue.");
    const avatarId = request.params.id.toLowerCase();
    const avatar = user.guest ? await store.builtInAgentAvatar(user.id, avatarId, true) : await store.profileAvatar(user.id, avatarId);
    return sendRasterImage(reply, avatar);
  });
}
