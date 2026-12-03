import type { ChannelCreationPolicy, WorkspaceRole, WorkspaceSignupMode } from "@eldstad/protocol";
import type { Database } from "./database-schema.js";
import { RequestError } from "./request-error.js";

export type WorkspaceRecord = {
  id: string; name: string; demo: boolean; role: WorkspaceRole; default_channel_id: string | null;
  channel_creation_policy: ChannelCreationPolicy; community_mode: boolean; signup_mode: WorkspaceSignupMode; signup_domains: string[];
  community_channel_agents_enabled: boolean;
  join_announcement_channel_id: string | null;
};

export async function workspaceForRole(database: Database, userId: string, minimumRole: WorkspaceRole,
  { lock, allowDemo }: { lock?: boolean; allowDemo?: boolean } = {}): Promise<WorkspaceRecord> {
  let query = database.selectFrom("workspaces as workspace")
    .innerJoin("workspace_members as membership", "membership.workspace_id", "workspace.id")
    .select(["workspace.id", "workspace.name", "workspace.demo", "workspace.default_channel_id", "workspace.channel_creation_policy",
      "workspace.community_mode", "workspace.community_channel_agents_enabled", "workspace.signup_mode", "workspace.signup_domains",
      "workspace.join_announcement_channel_id", "membership.role"])
    .where("membership.user_id", "=", userId).where("membership.revoked_at", "is", null);
  if (minimumRole === "owner") query = query.where("membership.role", "=", "owner");
  if (minimumRole === "admin") query = query.where("membership.role", "in", ["owner", "admin"]);
  if (!allowDemo) query = query.where("workspace.demo", "=", false);
  const found = await (lock ? query.forUpdate("workspace") : query).executeTakeFirst();
  // The membership row may have changed while waiting for the workspace lock.
  const workspace = lock && found ? await query.where("workspace.id", "=", found.id).executeTakeFirst() : found;
  if (!workspace) throw new RequestError(403, {
    owner: "Only workspace owners can manage this workspace.",
    admin: "Only workspace owners and admins can manage members.",
    member: "Active workspace membership is required.",
  }[minimumRole]);
  return workspace;
}

export function guestMembership(database: Database, userId: string) {
  return database.selectFrom("guest_channel_access as guest")
    .innerJoin("channels as channel", "channel.id", "guest.channel_id")
    .select(["channel.id", "channel.name", "channel.description", "channel.workspace_id", "channel.archived_at", "channel.posting_policy",
      "guest.joined_sequence", "guest.read_through"])
    .where("guest.user_id", "=", userId).where("guest.revoked_at", "is", null)
    .where("channel.visibility", "=", "private").executeTakeFirst();
}
