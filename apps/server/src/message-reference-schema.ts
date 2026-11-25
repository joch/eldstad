import { messageReferenceLimit } from "@eldstad/protocol";

export const messageReferenceSchema = {
  type: "array", maxItems: messageReferenceLimit, items: {
    type: "object", additionalProperties: false, required: ["kind", "id", "start", "end"],
    properties: {
      kind: { type: "string", enum: ["user", "channel", "role", "agent"] },
      id: { type: "string", minLength: 1, maxLength: 128 },
      start: { type: "integer", minimum: 0, maximum: 16000 },
      end: { type: "integer", minimum: 1, maximum: 16000 },
    },
  },
};
