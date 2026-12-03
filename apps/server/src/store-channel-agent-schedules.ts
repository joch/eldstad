import { randomUUID } from "node:crypto";
import type { ChannelAgentSchedule, ChannelAgentScheduleInput } from "@eldstad/protocol";
import { sql } from "kysely";
import { channelAgentHistoryLimit, recentAgentMessages } from "./agent-conversation.js";
import type { ChannelAgentScheduleRecord, Database } from "./database-schema.js";
import { nextTaskRun } from "./personal-agent-task-clock.js";
import { RequestError } from "./request-error.js";
import { isRoomChannel } from "./store-channel-queries.js";
import { builtInAgentMessageOf, nextChannelSequence, selectMessages } from "./store-messages.js";

export type ChannelAgentScheduleJob = {
  agentId: string; channelId: string; workspaceId: string; revision: string; scheduledFor: Date; claimId: string;
};

const releaseClaim = { claim_id: null, claim_until: null } as const;
const activeUnsharedChannel = sql<boolean>`channel.archived_at is null and ${isRoomChannel}
  and not exists (
    select 1 from channel_shares as share where share.channel_id = channel.id
      and share.revoked_at is null and share.peer_id is not null
  ) and not exists (
    select 1 from federation_relationships as relation where relation.channel_id = channel.id
      and (relation.state = 'active' or (relation.state = 'pending' and relation.expires_at > clock_timestamp()))
  )`;

function scheduleInput(row: ChannelAgentScheduleRecord): ChannelAgentScheduleInput {
  return { channelId: row.channel_id, recurrence: row.recurrence, time: row.local_time, timeZone: row.time_zone,
    paused: row.paused, ...(row.weekday !== null && { weekday: row.weekday }), ...(row.prompt !== null && { prompt: row.prompt }) };
}

function scheduleOf(row: ChannelAgentScheduleRecord): ChannelAgentSchedule {
  return { ...scheduleInput(row), nextRunAt: row.next_run_at?.toISOString() ?? null,
    ...(row.last_run_at && { lastRun: { at: row.last_run_at.toISOString(), ...(row.last_error && { error: row.last_error }) } }) };
}

async function clockNow(database: Database): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(database);
  return rows[0].now;
}

function nextScheduleRun(input: ChannelAgentScheduleInput, after: Date): Date {
  const next = nextTaskRun(input, after);
  if (!next) throw new RequestError(422, "Choose a valid schedule for this channel agent.");
  return next;
}

export async function readChannelAgentSchedules(database: Database, agentIds: readonly string[]): Promise<Map<string, ChannelAgentSchedule[]>> {
  const grouped = new Map<string, ChannelAgentSchedule[]>();
  if (!agentIds.length) return grouped;
  const schedules = await database.selectFrom("channel_agent_schedules").selectAll().where("agent_id", "in", agentIds)
    .orderBy("agent_id").orderBy("channel_id").execute();
  for (const row of schedules) {
    const agentSchedules = grouped.get(row.agent_id) ?? [];
    agentSchedules.push(scheduleOf(row));
    grouped.set(row.agent_id, agentSchedules);
  }
  return grouped;
}

// The caller holds the workspace and old/new channel locks used to save an agent.
export async function configureChannelAgentSchedules(database: Database, agentId: string, userId: string,
  channelIds: readonly string[], input: readonly ChannelAgentScheduleInput[] | undefined): Promise<ChannelAgentSchedule[]> {
  const previous = await database.selectFrom("channel_agent_schedules").selectAll().where("agent_id", "=", agentId)
    .orderBy("channel_id").execute();
  const assigned = new Set(channelIds);
  const destinations = input ? new Set(input.map(({ channelId }) => channelId)) : assigned;
  if (input && (destinations.size !== input.length || [...destinations].some((channelId) => !assigned.has(channelId)))) {
    throw new RequestError(422, "Choose one schedule per assigned channel.");
  }
  const removed = previous.filter(({ channel_id }) => !destinations.has(channel_id)).map(({ channel_id }) => channel_id);
  if (removed.length) {
    await database.deleteFrom("channel_agent_schedules").where("agent_id", "=", agentId).where("channel_id", "in", removed).execute();
  }
  if (!input) return previous.filter(({ channel_id }) => assigned.has(channel_id)).map(scheduleOf);

  const byChannel = new Map(previous.map((schedule) => [schedule.channel_id, schedule]));
  const saved = [];
  for (const settings of input.toSorted((left, right) => left.channelId.localeCompare(right.channelId))) {
    saved.push(await saveChannelAgentSchedule(database, agentId, userId, settings, byChannel.get(settings.channelId)));
  }
  return saved;
}

async function saveChannelAgentSchedule(database: Database, agentId: string, userId: string,
  input: ChannelAgentScheduleInput, previous?: ChannelAgentScheduleRecord): Promise<ChannelAgentSchedule> {
  const weekday = input.recurrence === "weekly" ? input.weekday ?? null : null;
  const prompt = input.prompt ?? null;
  if (input.recurrence === "weekly" && weekday === null) throw new RequestError(422, "Choose a day of the week.");
  if (previous && previous.recurrence === input.recurrence
    && previous.local_time === input.time && previous.time_zone === input.timeZone && previous.weekday === weekday
    && previous.prompt === prompt && previous.paused === input.paused) {
    return scheduleOf(previous);
  }
  const channel = await database.selectFrom("channels as channel").select("channel.id")
    .where("channel.id", "=", input.channelId).where(activeUnsharedChannel).executeTakeFirst();
  if (!channel) throw new RequestError(422, "Choose an active, unshared channel assigned to this agent.");

  const schedule = {
    agent_id: agentId, channel_id: input.channelId, configured_by: userId,
    recurrence: input.recurrence, local_time: input.time, time_zone: input.timeZone, weekday, prompt, paused: input.paused,
    next_run_at: input.paused ? null : nextScheduleRun(input, await clockNow(database)), occurrence_id: randomUUID(), ...releaseClaim,
    last_run_at: previous?.last_run_at ?? null, last_error: previous?.last_error ?? null,
    last_succeeded_for: previous?.last_succeeded_for ?? null,
  };
  const saved = await database.insertInto("channel_agent_schedules").values(schedule)
    .onConflict((conflict) => conflict.columns(["agent_id", "channel_id"]).doUpdateSet(schedule)).returningAll().executeTakeFirstOrThrow();
  return scheduleOf(saved);
}

function enabledSchedules(database: Database) {
  return database.selectFrom("channel_agent_schedules as schedule")
    .innerJoin("built_in_agent_settings as settings", "settings.agent_id", "schedule.agent_id")
    .innerJoin("agents as agent", "agent.id", "settings.agent_id")
    .innerJoin("agent_channel_grants as grant", (join) => join.onRef("grant.agent_id", "=", "schedule.agent_id")
      .onRef("grant.channel_id", "=", "schedule.channel_id"))
    .innerJoin("channels as channel", (join) => join.onRef("channel.id", "=", "schedule.channel_id")
      .onRef("channel.workspace_id", "=", "settings.workspace_id"))
    .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
    .innerJoin("workspace_members as staff", (join) => join.onRef("staff.workspace_id", "=", "workspace.id")
      .onRef("staff.user_id", "=", "schedule.configured_by"))
    .innerJoin("channel_members as owner", (join) => join.onRef("owner.channel_id", "=", "channel.id")
      .onRef("owner.user_id", "=", "schedule.configured_by"))
    .where("settings.enabled", "=", true).where("schedule.paused", "=", false)
    .where("grant.revoked_at", "is", null).where("staff.revoked_at", "is", null)
    .where("staff.role", "in", ["owner", "admin"]).where("owner.role", "=", "owner")
    .where((eb) => eb.or([eb("workspace.community_mode", "=", false), eb("workspace.community_channel_agents_enabled", "=", true)]))
    .where(activeUnsharedChannel);
}

export async function claimChannelAgentSchedule(database: Database): Promise<ChannelAgentScheduleJob | undefined> {
  return database.transaction().execute(async (transaction) => {
    const due = await enabledSchedules(transaction)
      .select(["schedule.agent_id", "schedule.channel_id", "schedule.next_run_at", "settings.workspace_id", "settings.revision"])
      .where("schedule.next_run_at", "<=", sql<Date>`clock_timestamp()`)
      .where((eb) => eb.or([eb("schedule.claim_until", "is", null), eb("schedule.claim_until", "<=", sql<Date>`clock_timestamp()`)]))
      .orderBy("schedule.next_run_at").orderBy("schedule.agent_id").orderBy("schedule.channel_id")
      .limit(1).forUpdate("schedule").skipLocked().executeTakeFirst();
    if (!due?.next_run_at) return;
    const claimId = randomUUID();
    await transaction.updateTable("channel_agent_schedules").where("agent_id", "=", due.agent_id).where("channel_id", "=", due.channel_id)
      .set({ claim_id: claimId, claim_until: sql<Date>`clock_timestamp() + interval '150 seconds'` }).execute();
    return { agentId: due.agent_id, channelId: due.channel_id, workspaceId: due.workspace_id,
      revision: due.revision, scheduledFor: due.next_run_at, claimId };
  });
}

function liveJob(database: Database, job: ChannelAgentScheduleJob) {
  return enabledSchedules(database).where("schedule.agent_id", "=", job.agentId).where("schedule.channel_id", "=", job.channelId)
    .where("schedule.claim_id", "=", job.claimId).where("schedule.claim_until", ">", sql<Date>`clock_timestamp()`)
    .where("settings.revision", "=", job.revision);
}

export async function mayRunChannelAgentSchedule(database: Database, job: ChannelAgentScheduleJob): Promise<boolean> {
  return Boolean(await liveJob(database, job).select("schedule.agent_id").executeTakeFirst());
}

export async function readChannelAgentScheduleJob(database: Database, job: ChannelAgentScheduleJob) {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const row = await liveJob(transaction, job).selectAll("schedule").select([
      "agent.name", "settings.instructions", "settings.web", "settings.provider_kind", "settings.provider_model", "settings.revision",
      "channel.name as channel_name", "channel.visibility",
    ]).executeTakeFirst();
    if (!row) return;
    const connectors = await transaction.selectFrom("built_in_agent_connectors").selectAll()
      .where("agent_id", "=", job.agentId).orderBy("position").execute();
    const messages = await selectMessages(transaction, false).where("messages.channel_id", "=", job.channelId)
      .where("messages.deleted_at", "is", null).orderBy("messages.sequence", "desc").limit(channelAgentHistoryLimit).execute();
    const recentMessages = recentAgentMessages(messages.reverse().map((message) => builtInAgentMessageOf(message)), channelAgentHistoryLimit);
    const { agent_id, name, instructions, web, provider_kind, provider_model, revision, channel_name, visibility } = row;
    return { agent: { agent_id, name, instructions, web, provider_kind, provider_model, revision, channel_name, visibility },
      connectors, recentMessages, schedule: scheduleInput(row), lastSucceededFor: row.last_succeeded_for };
  });
}

export async function finishChannelAgentSchedule(database: Database, job: ChannelAgentScheduleJob,
  output: { body: string } | { error: string } | "requeue",
  recordPost: (database: Database, channelId: string, sequence: string, messageId: string) => Promise<void>): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    // Match the workspace → channel → schedule lock order of agent and channel settings updates.
    const workspace = await transaction.selectFrom("workspaces").select("id").where("id", "=", job.workspaceId).forShare().executeTakeFirst();
    if (!workspace) return;
    const channel = await transaction.selectFrom("channels").select("id").where("id", "=", job.channelId).forUpdate().executeTakeFirst();
    if (!channel) return;
    const schedule = await transaction.selectFrom("channel_agent_schedules").selectAll()
      .where("agent_id", "=", job.agentId).where("channel_id", "=", job.channelId).where("claim_id", "=", job.claimId)
      .where("claim_until", ">", sql<Date>`clock_timestamp()`).forUpdate().executeTakeFirst();
    if (!schedule) return;
    const update = transaction.updateTable("channel_agent_schedules").where("agent_id", "=", job.agentId).where("channel_id", "=", job.channelId);
    if (output === "requeue" || !await mayRunChannelAgentSchedule(transaction, job)) {
      await update.set(releaseClaim).execute();
      return;
    }
    if ("body" in output) {
      const sequence = await nextChannelSequence(transaction, job.channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: job.channelId, agent_id: job.agentId, thread_id: null,
        idempotency_key: schedule.occurrence_id, body: output.body, sequence,
      }).returning("id").executeTakeFirstOrThrow();
      await recordPost(transaction, job.channelId, sequence, message.id);
    }
    const now = await clockNow(transaction);
    // Skip past missed occurrences after interruption instead of posting a burst of reports.
    await update.set({ ...releaseClaim, next_run_at: nextScheduleRun(scheduleInput(schedule), now), occurrence_id: randomUUID(),
      last_run_at: now, last_error: "error" in output ? output.error : null,
      ...("body" in output && { last_succeeded_for: job.scheduledFor }) }).execute();
  });
}
