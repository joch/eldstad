import { randomUUID } from "node:crypto";
import type { Database } from "./database-schema.js";
import { RequestError } from "./request-error.js";
import { workspaceForRole } from "./store-access.js";
import { isRoomChannel } from "./store-channel-queries.js";
import { nextChannelSequence, recordMessageCreated } from "./store-messages.js";

export function joinAnnouncementChannels(database: Database, workspaceId: string) {
  return database.selectFrom("channels as channel").select(["channel.id", "channel.name"])
    .where("channel.workspace_id", "=", workspaceId).where("channel.visibility", "=", "workspace")
    .where("channel.archived_at", "is", null).where(isRoomChannel)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("channel_shares as share").select("share.id")
      .whereRef("share.channel_id", "=", "channel.id").where("share.revoked_at", "is", null).where("share.peer_id", "is not", null))));
}

export async function setJoinAnnouncementChannel(database: Database, userId: string, channelId: string | null): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "admin", { lock: true });
    if (channelId) {
      await transaction.selectFrom("channels").select("id").where("workspace_id", "=", workspace.id)
        .where("id", "=", channelId).forUpdate().executeTakeFirst();
      const channel = await joinAnnouncementChannels(transaction, workspace.id).where("channel.id", "=", channelId).executeTakeFirst();
      if (!channel) throw new RequestError(422, "Choose an active workspace channel without federation.");
    }
    await transaction.updateTable("workspaces").set({ join_announcement_channel_id: channelId }).where("id", "=", workspace.id).execute();
  });
}

export async function announceWorkspaceJoin(database: Database, workspaceId: string, name: string): Promise<void> {
  // Signup has already locked this workspace and its workspace-visible channels.
  const workspace = await database.selectFrom("workspaces").select(["join_announcement_channel_id", "community_mode"])
    .where("id", "=", workspaceId).executeTakeFirstOrThrow();
  const channelId = workspace.join_announcement_channel_id;
  if (!channelId || !await joinAnnouncementChannels(database, workspaceId).where("channel.id", "=", channelId).executeTakeFirst()) return;

  const sequence = await nextChannelSequence(database, channelId);
  const message = await database.insertInto("messages").values({
    channel_id: channelId, system_kind: "workspace_join", thread_id: null,
    body: `${name} joined the workspace.`, sequence, idempotency_key: randomUUID(),
  }).returning("id").executeTakeFirstOrThrow();

  if (!workspace.community_mode) {
    const agents = await database.selectFrom("built_in_agent_settings as settings")
      .innerJoin("agent_channel_grants as grant", "grant.agent_id", "settings.agent_id")
      .select("settings.agent_id").where("settings.workspace_id", "=", workspaceId).where("grant.channel_id", "=", channelId)
      .where("grant.revoked_at", "is", null).where("settings.enabled", "=", true).where("settings.react_to_member_joins", "=", true)
      .execute();
    if (agents.length) {
      await database.insertInto("message_reactions").values(agents.map(({ agent_id }) => ({
        channel_id: channelId, message_id: message.id, agent_id, user_id: null, emoji: "👋", custom_emoji_id: null,
      }))).execute();
    }
  }
  await recordMessageCreated(database, channelId, sequence, message.id);
}
