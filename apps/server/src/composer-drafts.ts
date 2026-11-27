import { toUSVString } from "node:util";
import { composerDraftTextLimit, type ChatUser, type ComposerDraftContent } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { messageReferenceSchema } from "./message-reference-schema.js";
import { RequestError, type ChatStore } from "./store.js";

const uuid = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const scopePattern = new RegExp(`^(local|shared):(${uuid}):(${uuid})?$`);
const writeSchema = {
  type: "object", additionalProperties: false, required: ["scope", "expectedRevision", "content"],
  properties: {
    scope: { type: "string", maxLength: 80 },
    expectedRevision: { type: "integer", minimum: 0, maximum: 2_147_483_646 },
    content: {
      anyOf: [
        { type: "null" },
        {
          type: "object", additionalProperties: false, required: ["text"],
          properties: { text: { type: "string", minLength: 1, maxLength: composerDraftTextLimit }, references: messageReferenceSchema },
        },
      ],
    },
  },
};

type WriteDraftInput = { scope: string; expectedRevision: number; content: ComposerDraftContent | null };

export function registerComposerDrafts(app: FastifyInstance, store: ChatStore,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>) {
  app.get("/api/chat/drafts", async (request) => {
    const { id } = await requireUser(request);
    return { drafts: await store.listComposerDrafts(id) };
  });

  app.put<{ Body: WriteDraftInput }>("/api/chat/drafts", { schema: { body: writeSchema } }, async (request) => {
    const { id } = await requireUser(request);
    const { scope, expectedRevision, content } = request.body;
    const [, kind, channelId, threadId] = scopePattern.exec(scope) ?? [];
    if (kind !== "local" && kind !== "shared") throw new RequestError(400, "Use a valid draft destination.");

    if (content && (!content.text.trim() || content.text.length > composerDraftTextLimit || content.text.includes("\u0000")
        || content.references?.some((reference) => reference.id.includes("\u0000"))
        || (kind === "shared" && content.references?.length))) {
      throw new RequestError(400, "Use valid draft text and references.");
    }
    const normalized = content ? {
      text: toUSVString(content.text), references: content.references?.map((reference) => ({ ...reference, id: toUSVString(reference.id) })),
    } : null;
    return store.writeComposerDraft(id, {
      kind, channelId: channelId.toLowerCase(), threadId: threadId?.toLowerCase() ?? null,
    }, expectedRevision, normalized);
  });
}
