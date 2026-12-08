import { randomUUID } from "node:crypto";
import type {
  ChannelAgentSchedule, ChannelAgentScheduleInput, ScheduledChannelAgentRun, ScheduledChannelAgentRunEvent, ScheduledChannelAgentRunTrace,
} from "@eldstad/protocol";
import { type Expression, type Selectable, sql } from "kysely";
import { channelAgentHistoryLimit, recentAgentMessages } from "./agent-conversation.js";
import { parseBuiltInAgentUrl } from "./built-in-agent-http.js";
import { channelAgentClaimDeadline, channelAgentRunLimits, type ChannelAgentRunLimits } from "./built-in-agent-run-limits.js";
import type { ChannelAgentScheduleRecord, ChannelAgentScheduleRunRecord, Database } from "./database-schema.js";
import { nextTaskRun } from "./personal-agent-task-clock.js";
import { RequestError, unavailable } from "./request-error.js";
import { isRoomChannel } from "./store-channel-queries.js";
import { builtInAgentMessageOf, nextChannelSequence, selectMessages } from "./store-messages.js";

export type ChannelAgentScheduleJob = {
  agentId: string; channelId: string; workspaceId: string; revision: string; scheduledFor: Date; claimId: string;
  limits: ChannelAgentRunLimits;
} & ({ trigger: "schedule" } | { trigger: "test"; requesterId: string; scheduleRevision: string; anchorAt: Date | null });
export type ChannelAgentScheduleOutput = { body: string } | { error: string } | "requeue";
export type ChannelAgentScheduleRunError = NonNullable<ScheduledChannelAgentRun["error"]>;
export type ChannelAgentScheduleEvent = Omit<ScheduledChannelAgentRunEvent, "id" | "at">;
type ScheduleRow = Selectable<ChannelAgentScheduleRecord>;

const releaseClaim = { claim_id: null, claim_until: null } as const;
const expiredRunError = { code: "interrupted", message: "The worker stopped before this run finished." } as const;
const revokedRunError = { code: "access_revoked", message: "The schedule or agent no longer has access to this channel." } as const;
const maxRunEvents = 200;
const maxRunHistory = 30;
const maxPageTraceUrlLength = 2_000;
const activeUnsharedChannel = sql<boolean>`channel.archived_at is null and channel.kind = 'chat' and ${isRoomChannel}
  and not exists (
    select 1 from channel_shares as share where share.channel_id = channel.id
      and share.revoked_at is null and share.peer_id is not null
  ) and not exists (
    select 1 from federation_relationships as relation where relation.channel_id = channel.id
      and (relation.state = 'active' or (relation.state = 'pending' and relation.expires_at > clock_timestamp()))
  )`;

function scheduleInput(row: ScheduleRow): ChannelAgentScheduleInput {
  return { channelId: row.channel_id, recurrence: row.recurrence, time: row.local_time, timeZone: row.time_zone,
    paused: row.paused, ...(row.weekday !== null && { weekday: row.weekday }), ...(row.prompt !== null && { prompt: row.prompt }) };
}

function scheduleOf(row: ScheduleRow): ChannelAgentSchedule {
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
  input: ChannelAgentScheduleInput, previous?: ScheduleRow): Promise<ChannelAgentSchedule> {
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
    config_revision: randomUUID(),
    last_run_at: previous?.last_run_at ?? null, last_error: previous?.last_error ?? null,
    last_succeeded_for: previous?.last_succeeded_for ?? null,
  };
  const saved = await database.insertInto("channel_agent_schedules").values(schedule)
    .onConflict((conflict) => conflict.columns(["agent_id", "channel_id"]).doUpdateSet(schedule)).returningAll().executeTakeFirstOrThrow();
  return scheduleOf(saved);
}

function eligibleAgentChannels(database: Database) {
  return database.selectFrom("built_in_agent_settings as settings")
    .innerJoin("agents as agent", "agent.id", "settings.agent_id")
    .innerJoin("agent_channel_grants as grant", "grant.agent_id", "settings.agent_id")
    .innerJoin("channels as channel", (join) => join.onRef("channel.id", "=", "grant.channel_id")
      .onRef("channel.workspace_id", "=", "settings.workspace_id"))
    .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
    .where("grant.revoked_at", "is", null)
    .where((eb) => eb.or([eb("workspace.community_mode", "=", false), eb("workspace.community_channel_agents_enabled", "=", true)]))
    .where(activeUnsharedChannel);
}

function channelOwnedByStaff(userId: string | Expression<string>) {
  return sql<boolean>`exists (
    select 1 from workspace_members as staff
    inner join channel_members as membership on membership.user_id = staff.user_id and membership.channel_id = channel.id
    where staff.workspace_id = workspace.id and staff.user_id = ${userId} and staff.revoked_at is null
      and staff.role in ('owner', 'admin') and membership.role = 'owner'
  )`;
}

function ownsAgentChannels(userId: string) {
  return sql<boolean>`not exists (
    select 1 from agent_channel_grants as assigned
    where assigned.agent_id = settings.agent_id and (assigned.revoked_at is null or assigned.channel_id = settings.channel_id)
      and not exists (
        select 1 from channel_members as membership where membership.channel_id = assigned.channel_id
          and membership.user_id = ${userId} and membership.role = 'owner'
      )
  )`;
}

function eligibleTestChannels(database: Database, requesterId: string) {
  return eligibleAgentChannels(database).where(channelOwnedByStaff(requesterId)).where(ownsAgentChannels(requesterId));
}

function eligibleSchedules(database: Database) {
  return eligibleAgentChannels(database).innerJoin("channel_agent_schedules as schedule", (join) =>
    join.onRef("schedule.agent_id", "=", "settings.agent_id").onRef("schedule.channel_id", "=", "channel.id"));
}

function enabledSchedules(database: Database) {
  return eligibleSchedules(database).where("settings.enabled", "=", true).where("schedule.paused", "=", false)
    .where(channelOwnedByStaff(sql<string>`schedule.configured_by`));
}

function testSchedules(database: Database, requesterId: string) {
  return eligibleSchedules(database).where(channelOwnedByStaff(requesterId)).where(ownsAgentChannels(requesterId));
}

export async function claimChannelAgentSchedule(database: Database): Promise<ChannelAgentScheduleJob | undefined> {
  return database.transaction().execute(async (transaction) => {
    const due = await enabledSchedules(transaction)
      .select(["schedule.agent_id", "schedule.channel_id", "schedule.next_run_at", "schedule.claim_id", "settings.workspace_id",
        "settings.revision", "settings.provider_kind", "settings.provider_model", "settings.max_run_turns", "settings.run_timeout_seconds"])
      .where("schedule.next_run_at", "<=", sql<Date>`clock_timestamp()`)
      .where((eb) => eb.or([eb("schedule.claim_until", "is", null), eb("schedule.claim_until", "<=", sql<Date>`clock_timestamp()`)]))
      .orderBy("schedule.next_run_at").orderBy("schedule.agent_id").orderBy("schedule.channel_id")
      .limit(1).forUpdate("schedule").skipLocked().executeTakeFirst();
    if (!due?.next_run_at) return;
    const claimId = randomUUID();
    const limits = channelAgentRunLimits(due.max_run_turns, due.run_timeout_seconds, true);
    if (due.claim_id) await interruptRun(transaction, due.claim_id, expiredRunError);
    const lease = await transaction.updateTable("channel_agent_schedules").where("agent_id", "=", due.agent_id).where("channel_id", "=", due.channel_id)
      .set({ claim_id: claimId, claim_until: channelAgentClaimDeadline(limits.timeoutMs) })
      .returning("claim_until").$narrowType<{ claim_until: Date }>().executeTakeFirstOrThrow();
    await transaction.insertInto("channel_agent_schedule_runs").values({
      id: claimId, agent_id: due.agent_id, channel_id: due.channel_id, scheduled_for: due.next_run_at, lease_until: lease.claim_until,
      provider: due.provider_kind, model: due.provider_model, max_turns: limits.maxTurns, timeout_ms: limits.timeoutMs,
    }).execute();
    return { trigger: "schedule", agentId: due.agent_id, channelId: due.channel_id, workspaceId: due.workspace_id,
      revision: due.revision, scheduledFor: due.next_run_at, claimId, limits };
  });
}

function errorText(message: string): string {
  return message.replaceAll("\u0000", "").trim().slice(0, 500) || "The scheduled run failed.";
}

async function interruptRun(database: Database, runId: string, error: ChannelAgentScheduleRunError): Promise<void> {
  await database.updateTable("channel_agent_schedule_runs").set({
    status: "interrupted", finished_at: sql<Date>`greatest(started_at, least(statement_timestamp(), lease_until))`,
    error_code: sql`case when lease_until <= statement_timestamp() then ${expiredRunError.code} else ${error.code} end`,
    error_message: sql`case when lease_until <= statement_timestamp() then ${expiredRunError.message} else ${errorText(error.message)} end`,
  }).where("id", "=", runId).where("status", "in", ["queued", "running"]).execute();
}

function channelRuns(database: Database, agentId: string, channelId: string, userId: string) {
  return database.selectFrom("channel_agent_schedule_runs").selectAll().select(sql<Date>`clock_timestamp()`.as("read_at"))
    .where("agent_id", "=", agentId).where("channel_id", "=", channelId)
    .where((eb) => eb.or([eb("trigger", "=", "schedule"), eb("requester_id", "=", userId)]))
    .where("started_at", ">=", sql<Date>`clock_timestamp() - interval '30 days'`);
}

function runOf(row: Selectable<ChannelAgentScheduleRunRecord> & { read_at: Date }): ScheduledChannelAgentRun {
  const expiredLease = row.status === "running" && row.lease_until && row.lease_until <= row.read_at ? row.lease_until : undefined;
  const finished = expiredLease ? new Date(Math.max(expiredLease.getTime(), row.started_at.getTime())) : row.finished_at;
  const error = expiredLease ? expiredRunError : row.error_code && row.error_message
    ? { code: row.error_code, message: row.error_message } : undefined;
  return {
    id: row.id, scheduledFor: row.scheduled_for.toISOString(), startedAt: row.started_at.toISOString(),
    trigger: row.trigger, status: expiredLease ? "interrupted" : row.status, provider: row.provider, model: row.model, turns: row.turns,
    maxTurns: row.max_turns, timeoutMs: row.timeout_ms,
    ...(finished && { finishedAt: finished.toISOString() }), ...(error && { error }), ...(row.message_id && { messageId: row.message_id }),
    ...(row.published_at && { publishedAt: row.published_at.toISOString() }),
  };
}

export async function listChannelAgentRuns(database: Database, agentId: string, channelId: string, userId: string): Promise<ScheduledChannelAgentRun[]> {
  const runs = await channelRuns(database, agentId, channelId, userId).orderBy("started_at", "desc").orderBy("id", "desc").limit(maxRunHistory).execute();
  return runs.map(runOf);
}

async function mayPublishTestRun(database: Database, userId: string, agentId: string, channelId: string): Promise<boolean> {
  return Boolean(await eligibleTestChannels(database, userId).select("settings.agent_id").where("settings.agent_id", "=", agentId)
    .where("channel.id", "=", channelId).where("settings.enabled", "=", true).executeTakeFirst());
}

export async function readChannelAgentRunTrace(database: Database, agentId: string, channelId: string, runId: string,
  userId: string): Promise<ScheduledChannelAgentRunTrace | undefined> {
  const row = await channelRuns(database, agentId, channelId, userId).where("id", "=", runId).executeTakeFirst();
  if (!row) return;
  const rows = await database.selectFrom("channel_agent_schedule_run_events").selectAll().where("run_id", "=", runId).orderBy("id").limit(maxRunEvents).execute();
  const preview = row.trigger === "test" && row.preview_body
    ? { body: row.preview_body, canPublish: await mayPublishTestRun(database, userId, agentId, channelId) } : undefined;
  return { run: runOf(row), events: rows.map(({ id, at, type, turn, tool, duration_ms, outcome, page_url, page_reason }) => ({
    id, at: at.toISOString(), type, ...(turn !== null && { turn }), ...(tool && { tool }),
    ...(duration_ms !== null && { durationMs: duration_ms }), ...(outcome && { outcome }),
    ...((page_url || page_reason) && { page: { ...(page_url && { url: page_url }), ...(page_reason && { reason: page_reason }) } }),
  })), ...(preview && { preview }) };
}

// The caller holds the workspace and channel locks used to save an agent or publish a preview.
export async function enqueueChannelAgentTestRun(database: Database, userId: string, agentId: string, channelId: string,
  idempotencyKey: string): Promise<ScheduledChannelAgentRun> {
  const existing = await channelRuns(database, agentId, channelId, userId).where("id", "=", idempotencyKey)
    .where("trigger", "=", "test").executeTakeFirst();
  if (existing) return runOf(existing);

  const schedule = await testSchedules(database, userId).select([
    "schedule.config_revision", "schedule.last_succeeded_for", "settings.revision", "settings.provider_kind", "settings.provider_model",
    "settings.max_run_turns", "settings.run_timeout_seconds",
  ]).where("schedule.agent_id", "=", agentId).where("schedule.channel_id", "=", channelId).executeTakeFirst();
  if (!schedule) throw new RequestError(409, "Save a schedule for this active, unshared channel before testing it.");
  const limits = channelAgentRunLimits(schedule.max_run_turns, schedule.run_timeout_seconds, true);

  await database.updateTable("channel_agent_schedule_runs").set({ status: "interrupted", finished_at: sql<Date>`greatest(started_at, lease_until)`,
    error_code: expiredRunError.code, error_message: expiredRunError.message })
    .where("trigger", "=", "test").where("agent_id", "=", agentId).where("channel_id", "=", channelId)
    .where("requester_id", "=", userId).where("status", "=", "running").where("lease_until", "<=", sql<Date>`clock_timestamp()`).execute();
  const now = await clockNow(database);
  const queued = await database.insertInto("channel_agent_schedule_runs").values({
    id: idempotencyKey, agent_id: agentId, channel_id: channelId, trigger: "test", requester_id: userId,
    status: "queued", scheduled_for: now, started_at: now, lease_until: null, agent_revision: schedule.revision,
    schedule_revision: schedule.config_revision, anchor_at: schedule.last_succeeded_for,
    provider: schedule.provider_kind, model: schedule.provider_model, max_turns: limits.maxTurns, timeout_ms: limits.timeoutMs,
  }).onConflict((conflict) => conflict.doNothing()).returningAll().executeTakeFirst();
  if (!queued) throw new RequestError(409, "A test is already queued or running, or this request was already used.");
  return runOf({ ...queued, read_at: now });
}

export async function claimChannelAgentTestRun(database: Database): Promise<ChannelAgentScheduleJob | undefined> {
  return database.transaction().execute(async (transaction) => {
    const queued = await transaction.selectFrom("channel_agent_schedule_runs").selectAll()
      .where("trigger", "=", "test").where("status", "=", "queued")
      .orderBy("started_at").orderBy("id").limit(1).forUpdate().skipLocked().executeTakeFirst();
    if (!queued) return;
    const { id, agent_id, channel_id, requester_id, agent_revision, schedule_revision } = queued;
    if (!requester_id || !agent_revision || !schedule_revision) {
      await interruptRun(transaction, id, revokedRunError);
      return;
    }
    const schedule = await testSchedules(transaction, requester_id).select("settings.workspace_id")
      .where("schedule.agent_id", "=", agent_id).where("schedule.channel_id", "=", channel_id)
      .where("settings.revision", "=", agent_revision).where("schedule.config_revision", "=", schedule_revision).executeTakeFirst();
    if (!schedule) {
      await interruptRun(transaction, id, revokedRunError);
      return;
    }
    const limits = { maxTurns: queued.max_turns, timeoutMs: queued.timeout_ms };
    await transaction.updateTable("channel_agent_schedule_runs").set({ status: "running", started_at: sql<Date>`clock_timestamp()`,
      lease_until: channelAgentClaimDeadline(limits.timeoutMs) }).where("id", "=", id).execute();
    return { trigger: "test", agentId: agent_id, channelId: channel_id, requesterId: requester_id, revision: agent_revision,
      scheduleRevision: schedule_revision, workspaceId: schedule.workspace_id, scheduledFor: queued.scheduled_for,
      claimId: id, anchorAt: queued.anchor_at, limits };
  });
}

type RecordChannelPost = (database: Database, channelId: string, sequence: string, messageId: string) => Promise<void>;

async function publishAgentMessage(database: Database, agentId: string, channelId: string, idempotencyKey: string,
  body: string, recordPost: RecordChannelPost): Promise<string> {
  const sequence = await nextChannelSequence(database, channelId);
  const message = await database.insertInto("messages").values({
    channel_id: channelId, agent_id: agentId, thread_id: null, idempotency_key: idempotencyKey, body, sequence,
  }).returning("id").executeTakeFirstOrThrow();
  await recordPost(database, channelId, sequence, message.id);
  return message.id;
}

// The caller holds the workspace and channel locks. The run lock serializes publication with retries and lease cleanup.
export async function publishChannelAgentTestRun(database: Database, userId: string, agentId: string, channelId: string, runId: string,
  recordPost: RecordChannelPost): Promise<ScheduledChannelAgentRun> {
  const row = await channelRuns(database, agentId, channelId, userId).where("id", "=", runId).where("trigger", "=", "test")
    .where("requester_id", "=", userId).forUpdate().executeTakeFirst();
  if (!row) throw unavailable();
  if (row.published_at) return runOf(row);
  if (row.status !== "succeeded" || !row.preview_body) throw new RequestError(409, "This test has no preview to publish.");
  if (!await mayPublishTestRun(database, userId, agentId, channelId)) {
    throw new RequestError(409, "Enable this agent in an active, unshared channel before publishing the preview.");
  }
  const messageId = await publishAgentMessage(database, agentId, channelId, runId, row.preview_body, recordPost);
  const now = await clockNow(database);
  const published = await database.updateTable("channel_agent_schedule_runs").where("id", "=", runId)
    .set({ message_id: messageId, published_at: now, preview_body: null }).returningAll().executeTakeFirstOrThrow();
  return runOf({ ...published, read_at: now });
}

function pageTraceUrl(value: string | undefined, blocked: boolean): string | null {
  if (!value || value.length > maxPageTraceUrlLength) return null;
  try {
    const url = parseBuiltInAgentUrl(value);
    // Keep only the origin for blocked targets, which may have been invented by the model.
    const displayUrl = blocked ? url.origin : url.origin + url.pathname;
    return displayUrl.length <= maxPageTraceUrlLength ? displayUrl : null;
  } catch {
    return null;
  }
}

export async function recordChannelAgentRunEvent(database: Database, job: ChannelAgentScheduleJob, event: ChannelAgentScheduleEvent): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const row = await transaction.selectFrom("channel_agent_schedule_runs").select(["turns", "event_count"])
      .where("id", "=", job.claimId).where("agent_id", "=", job.agentId).where("channel_id", "=", job.channelId)
      .where("status", "=", "running").where("lease_until", ">", sql<Date>`clock_timestamp()`).forUpdate().executeTakeFirst();
    if (!row) return;
    const storeEvent = row.event_count < maxRunEvents;
    const turns = event.type === "model_started" ? row.turns + 1 : row.turns;
    if (!storeEvent && turns === row.turns) return;
    const eventCount = storeEvent ? row.event_count + 1 : row.event_count;
    if (storeEvent) {
      const duration = event.durationMs;
      const durationMs = duration !== undefined && Number.isFinite(duration) && duration >= 0
        ? Math.min(2_147_483_647, Math.round(duration)) : null;
      const page = event.type === "tool_finished" && event.tool === "read_public_page" ? event.page : undefined;
      await transaction.insertInto("channel_agent_schedule_run_events").values({
        run_id: job.claimId, id: eventCount, type: event.type, turn: event.turn ?? null,
        tool: event.tool?.replaceAll("\u0000", "").trim().slice(0, 120) || null,
        duration_ms: durationMs, outcome: event.outcome ?? null,
        page_url: pageTraceUrl(page?.url, event.outcome === "blocked"), page_reason: page?.reason ?? null,
      }).execute();
    }
    await transaction.updateTable("channel_agent_schedule_runs").set({ turns, event_count: eventCount }).where("id", "=", job.claimId).execute();
  });
}

export async function pruneChannelAgentRuns(database: Database): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    await transaction.updateTable("channel_agent_schedule_runs").set({ status: "interrupted", finished_at: sql<Date>`greatest(started_at, lease_until)`,
      error_code: expiredRunError.code, error_message: expiredRunError.message })
      .where("status", "=", "running").where("lease_until", "<=", sql<Date>`clock_timestamp()`).execute();
    await transaction.deleteFrom("channel_agent_schedule_runs").where("started_at", "<", sql<Date>`clock_timestamp() - interval '30 days'`).execute();
  });
}

function liveJob(database: Database, job: ChannelAgentScheduleJob) {
  if (job.trigger === "test") {
    return testSchedules(database, job.requesterId).where("schedule.agent_id", "=", job.agentId).where("schedule.channel_id", "=", job.channelId)
      .where("settings.revision", "=", job.revision).where("schedule.config_revision", "=", job.scheduleRevision)
      .where((eb) => eb.exists(eb.selectFrom("channel_agent_schedule_runs as run").select("run.id")
        .where("run.id", "=", job.claimId).where("run.trigger", "=", "test").where("run.requester_id", "=", job.requesterId)
        .whereRef("run.agent_id", "=", "schedule.agent_id").whereRef("run.channel_id", "=", "schedule.channel_id")
        .where("run.status", "=", "running").where("run.lease_until", ">", sql<Date>`clock_timestamp()`)));
  }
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
      connectors, recentMessages, schedule: scheduleInput(row), lastSucceededFor: job.trigger === "test" ? job.anchorAt : row.last_succeeded_for };
  });
}

function lockedRun(database: Database, job: ChannelAgentScheduleJob) {
  return database.selectFrom("channel_agent_schedule_runs").select("id").where("id", "=", job.claimId)
    .where("agent_id", "=", job.agentId).where("channel_id", "=", job.channelId).where("trigger", "=", job.trigger)
    .where("status", "=", "running").where("lease_until", ">", sql<Date>`clock_timestamp()`).forUpdate().executeTakeFirst();
}

async function finishTestRun(database: Database, job: ChannelAgentScheduleJob & { trigger: "test" }, output: ChannelAgentScheduleOutput,
  error?: ChannelAgentScheduleRunError): Promise<void> {
  if (!await lockedRun(database, job)) {
    await interruptRun(database, job.claimId, expiredRunError);
    return;
  }
  const authorized = await mayRunChannelAgentSchedule(database, job);
  if (output === "requeue" || !authorized) {
    await interruptRun(database, job.claimId, error ?? (authorized ? expiredRunError : revokedRunError));
    return;
  }
  const body = "body" in output ? Array.from(output.body.replaceAll("\u0000", "").trim()).slice(0, 8_000).join("") : "";
  const failure: ChannelAgentScheduleRunError | undefined = "error" in output ? error ?? { code: "unexpected", message: output.error }
    : body ? undefined : { code: "unexpected", message: "The agent returned no preview." };
  await database.updateTable("channel_agent_schedule_runs").set({
    status: failure ? "failed" : "succeeded", finished_at: sql<Date>`clock_timestamp()`,
    error_code: failure?.code ?? null, error_message: failure ? errorText(failure.message) : null, preview_body: failure ? null : body,
  }).where("id", "=", job.claimId).execute();
}

export async function finishChannelAgentSchedule(database: Database, job: ChannelAgentScheduleJob,
  output: ChannelAgentScheduleOutput, recordPost: RecordChannelPost,
  error?: ChannelAgentScheduleRunError): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    // Match the workspace → channel → schedule lock order of agent and channel settings updates.
    const workspace = await transaction.selectFrom("workspaces").select("id").where("id", "=", job.workspaceId).forShare().executeTakeFirst();
    if (!workspace) return;
    const channel = await transaction.selectFrom("channels").select("id").where("id", "=", job.channelId).forUpdate().executeTakeFirst();
    if (!channel) return;
    if (job.trigger === "test") {
      await finishTestRun(transaction, job, output, error);
      return;
    }
    const schedule = await transaction.selectFrom("channel_agent_schedules").selectAll()
      .where("agent_id", "=", job.agentId).where("channel_id", "=", job.channelId).where("claim_id", "=", job.claimId)
      .where("claim_until", ">", sql<Date>`clock_timestamp()`).forUpdate().executeTakeFirst();
    if (!schedule) {
      await interruptRun(transaction, job.claimId, error ?? revokedRunError);
      return;
    }
    const update = transaction.updateTable("channel_agent_schedules").where("agent_id", "=", job.agentId).where("channel_id", "=", job.channelId);
    // Keep lease cleanup from interrupting this run while the post and final trace commit together.
    const trace = await lockedRun(transaction, job);
    if (!trace) {
      await update.set(releaseClaim).execute();
      await interruptRun(transaction, job.claimId, expiredRunError);
      return;
    }
    const authorized = await mayRunChannelAgentSchedule(transaction, job);
    if (output === "requeue" || !authorized) {
      await update.set(releaseClaim).execute();
      await interruptRun(transaction, job.claimId, error ?? (authorized ? expiredRunError : revokedRunError));
      return;
    }
    const messageId = "body" in output
      ? await publishAgentMessage(transaction, job.agentId, job.channelId, schedule.occurrence_id, output.body, recordPost) : null;
    const now = await clockNow(transaction);
    const failure = "error" in output ? error ?? { code: "unexpected", message: output.error } : undefined;
    const failureMessage = failure ? errorText(failure.message) : null;
    // Skip past missed occurrences after interruption instead of posting a burst of reports.
    await update.set({ ...releaseClaim, next_run_at: nextScheduleRun(scheduleInput(schedule), now), occurrence_id: randomUUID(),
      last_run_at: now, last_error: failureMessage,
      ...("body" in output && { last_succeeded_for: job.scheduledFor }) }).execute();
    await transaction.updateTable("channel_agent_schedule_runs").set({
      status: failure ? "failed" : "succeeded", finished_at: now, error_code: failure?.code ?? null, error_message: failureMessage, message_id: messageId,
    }).where("id", "=", job.claimId).where("status", "=", "running").execute();
  });
}
