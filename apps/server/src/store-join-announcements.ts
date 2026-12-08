import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { RequestError } from "./request-error.js";
import { workspaceForRole } from "./store-access.js";
import { isRoomChannel } from "./store-channel-queries.js";
import { nextChannelSequence, recordMessageCreated } from "./store-messages.js";

export function joinAnnouncementChannels(database: Database, workspaceId: string) {
  return database.selectFrom("channels as channel").select(["channel.id", "channel.name"])
    .where("channel.workspace_id", "=", workspaceId).where("channel.visibility", "=", "workspace")
    .where("channel.kind", "=", "chat")
    .where("channel.archived_at", "is", null).where(isRoomChannel)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("channel_shares as share").select("share.id")
      .whereRef("share.channel_id", "=", "channel.id").where("share.revoked_at", "is", null).where("share.peer_id", "is not", null))));
}

export async function setJoinAnnouncementChannel(database: Database, userId: string, channelId: string | null): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "admin", { lock: true });
    const previousChannelId = workspace.join_announcement_channel_id;
    const affected = [previousChannelId, channelId].filter((id): id is string => id !== null);
    if (affected.length) {
      await transaction.selectFrom("channels").select("id").where("workspace_id", "=", workspace.id)
        .where("id", "in", affected).orderBy("id").forUpdate().execute();
    }
    if (channelId) {
      const channel = await joinAnnouncementChannels(transaction, workspace.id).where("channel.id", "=", channelId).executeTakeFirst();
      if (!channel) throw new RequestError(422, "Choose an active workspace channel without federation.");
    }
    if (previousChannelId === channelId) return;
    await transaction.updateTable("workspaces").set({ join_announcement_channel_id: channelId }).where("id", "=", workspace.id).execute();
    if (previousChannelId) {
      await transaction.updateTable("built_in_agent_runs").set({ status: "cancelled", claim_id: null, claim_until: null })
        .where("channel_id", "=", previousChannelId).where(sql<boolean>`listen_event ->> 'type' = 'member_join'`)
        .where("status", "in", ["queued", "running"]).execute();
    }
  });
}

export async function announceWorkspaceJoin(database: Database, workspaceId: string, userId: string, name: string): Promise<void> {
  // Signup has already locked this workspace and its workspace-visible channels.
  const workspace = await database.selectFrom("workspaces").select(["join_announcement_channel_id", "community_mode", "community_channel_agents_enabled"])
    .where("id", "=", workspaceId).executeTakeFirstOrThrow();
  const channelId = workspace.join_announcement_channel_id;
  if (!channelId || !await joinAnnouncementChannels(database, workspaceId).where("channel.id", "=", channelId).executeTakeFirst()) return;

  const sequence = await nextChannelSequence(database, channelId);
  const message = await database.insertInto("messages").values({
    channel_id: channelId, system_kind: "workspace_join", workspace_join_user_id: userId, thread_id: null,
    body: `${name} joined the workspace.`, sequence, idempotency_key: randomUUID(),
  }).returning("id").executeTakeFirstOrThrow();

  if (!workspace.community_mode || workspace.community_channel_agents_enabled) {
    const agents = await database.selectFrom("built_in_agent_settings as settings")
      .innerJoin("agent_channel_grants as grant", "grant.agent_id", "settings.agent_id")
      .select(["settings.agent_id", "settings.revision"]).where("settings.workspace_id", "=", workspaceId).where("grant.channel_id", "=", channelId)
      .where("grant.revoked_at", "is", null).where("settings.enabled", "=", true)
      .where(sql<boolean>`(settings.listen_subscriptions -> ${channelId}::text) ? 'member_join'`)
      .execute();
    if (agents.length) {
      await database.insertInto("built_in_agent_runs").values(agents.map(({ agent_id, revision }) => ({
        agent_id, revision, channel_id: channelId, thread_id: message.id, trigger_message_id: message.id, requester_id: userId,
        listen_event: { type: "member_join" as const }, listen_event_sequence: sequence,
        error: null, claim_id: null, claim_until: null, reply_message_id: null,
      }))).execute();
    }
  }
  await recordMessageCreated(database, channelId, sequence, message.id);
}
