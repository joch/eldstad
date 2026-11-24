import type { ChatUser } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { RequestError, type ChatStore } from "./store.js";

type RoleInput = { name: string; handle: string };
type RoleParams = { roleId: string };
type AssignmentParams = RoleParams & { memberId: string };

const roleId = { type: "string", format: "uuid" };
const memberId = { type: "string", minLength: 1, maxLength: 128 };
const object = (properties: object) => ({
  type: "object", additionalProperties: false, required: Object.keys(properties), properties,
});
const body = object({
  name: { type: "string", minLength: 1, maxLength: 80 },
  handle: { type: "string", minLength: 1, maxLength: 80 },
});
const reserved = new Set(["owner", "admin", "administrator", "member", "user", "everyone", "here", "channel", "all"]);

function roleInput(input: RoleInput): RoleInput {
  const name = input.name.trim();
  const handle = input.handle.trim().replace(/^@/, "").toLowerCase();
  if (!name || /[\p{Cc}\p{Cs}]/u.test(name)) throw new RequestError(400, "Enter a valid role name.");
  if (handle.length > 32 || !/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(handle)) {
    throw new RequestError(400, "Use a mention handle of up to 32 letters or digits, starting with a letter. Hyphens and underscores can separate words.");
  }
  if (reserved.has(handle)) throw new RequestError(400, "That mention handle is reserved.");
  return { name, handle };
}

export function registerWorkspaceRoleRoutes(
  app: FastifyInstance,
  store: ChatStore,
  requirePrivateUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  app.get("/api/workspace/roles", async (request) => ({
    roles: await store.listCustomWorkspaceRoles((await requirePrivateUser(request)).id),
  }));

  app.post<{ Body: RoleInput }>("/api/workspace/roles", { schema: { body } }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    const role = await store.saveCustomWorkspaceRole(user.id, roleInput(request.body));
    return reply.code(201).send({ role });
  });

  app.patch<{ Params: RoleParams; Body: RoleInput }>("/api/workspace/roles/:roleId", {
    schema: { params: object({ roleId }), body },
  }, async (request) => {
    const user = await requirePrivateUser(request);
    return { role: await store.saveCustomWorkspaceRole(user.id, roleInput(request.body), request.params.roleId.toLowerCase()) };
  });

  app.delete<{ Params: RoleParams }>("/api/workspace/roles/:roleId", {
    schema: { params: object({ roleId }) },
  }, async (request, reply) => {
    const user = await requirePrivateUser(request);
    await store.retireCustomWorkspaceRole(user.id, request.params.roleId.toLowerCase());
    return reply.code(204).send();
  });

  app.route<{ Params: AssignmentParams }>({
    method: ["PUT", "DELETE"], url: "/api/workspace/roles/:roleId/members/:memberId",
    schema: { params: object({ roleId, memberId }) },
    handler: async (request) => {
      const user = await requirePrivateUser(request);
      const { roleId, memberId } = request.params;
      const role = await store.setCustomWorkspaceRoleMember(user.id, roleId.toLowerCase(), memberId, request.method === "PUT");
      return { role };
    },
  });
}
