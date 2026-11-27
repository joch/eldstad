import { profileFieldLimits, type ChatUser, type ProfileDetails } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { RequestError, type ChatStore } from "./store.js";

const maxAvatarBytes = 256 * 1024;
const maxAvatarSide = 1024;
const maxConcurrentUploads = 8;
const rawContentType = "application/octet-stream";
const agentAvatarPath = "/api/workspace/built-in-agent/:agentId/avatar";
const agentAvatarParams = { type: "object", required: ["agentId"], properties: { agentId: { type: "string", format: "uuid" } } };
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const webpKeyframe = Buffer.from("9d012a", "hex");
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

function fitsAvatar(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= maxAvatarSide && height <= maxAvatarSide;
}

function isPngAvatar(bytes: Buffer): boolean {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngSignature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR"
    || !fitsAvatar(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false;

  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const chunk = bytes.toString("latin1", offset + 4, offset + 8);
    offset += 12 + length;
    if (offset > bytes.length || chunk === "acTL") return false;
    if (chunk === "IDAT" && length > 0) hasImageData = true;
    if (chunk === "IEND") return hasImageData && length === 0 && offset === bytes.length;
  }
  return false;
}

function isJpegAvatar(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.readUInt16BE(0) !== 0xffd8
      || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;

  let hasFrame = false;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (!marker || offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length - 2) return false;
    if (jpegFrameMarkers.has(marker)) {
      if (hasFrame || length < 8 || !fitsAvatar(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))) return false;
      hasFrame = true;
    }
    if (marker === 0xda) return hasFrame && offset + length < bytes.length - 2;
    offset += length;
  }
  return false;
}

function isWebpAvatar(bytes: Buffer): boolean {
  if (bytes.length < 26 || bytes.toString("latin1", 0, 4) !== "RIFF"
    || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString("latin1", 8, 12) !== "WEBP") return false;

  let hasImageData = false;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false;
    const chunk = bytes.toString("latin1", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    const end = data + length;
    offset = end + (length % 2);
    if (offset > bytes.length || chunk === "ANIM" || chunk === "ANMF") return false;

    if (chunk === "VP8X") {
      if (length !== 10 || (bytes[data]! & 0x02) !== 0
        || !fitsAvatar(bytes.readUIntLE(data + 4, 3) + 1, bytes.readUIntLE(data + 7, 3) + 1)) return false;
    }
    if (chunk === "VP8 ") {
      if (hasImageData || length <= 10 || !bytes.subarray(data + 3, data + 6).equals(webpKeyframe)
        || !fitsAvatar(bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff)) return false;
      hasImageData = true;
    }
    if (chunk === "VP8L") {
      if (hasImageData || length <= 5 || bytes[data] !== 0x2f) return false;
      const dimensions = bytes.readUInt32LE(data + 1);
      if (!fitsAvatar((dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1)) return false;
      hasImageData = true;
    }
  }
  return hasImageData;
}

function avatarContentType(bytes: Buffer): string {
  if (isPngAvatar(bytes)) return "image/png";
  if (isJpegAvatar(bytes)) return "image/jpeg";
  if (isWebpAvatar(bytes)) return "image/webp";
  throw new RequestError(415, "Choose a PNG, JPEG, or WebP image up to 1024 pixels per side.");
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
    uploads.addContentTypeParser(rawContentType, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    for (const agent of [false, true]) {
      uploads.put<{ Body: Buffer; Params: { agentId: string } }>(agent ? agentAvatarPath : "/api/profile/avatar", {
        bodyLimit: maxAvatarBytes,
        ...(agent && { schema: { params: agentAvatarParams } }),
        onRequest: async (request, reply) => {
          const { id } = await requireUser(request);
          if (agent) await store.requireAiProviderAdmin(id);
          if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== rawContentType) {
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
        const avatar = { bytes, contentType: avatarContentType(bytes) };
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
    return reply.type(avatar.contentType).headers({
      "Cache-Control": "private, no-store",
      "Content-Disposition": "inline",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    }).send(avatar.bytes);
  });
}
