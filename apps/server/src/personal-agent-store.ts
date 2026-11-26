import { createHash } from "node:crypto";
import type { PersonalAgentOrigin, PersonalAgentRun, PersonalAgentTask, PersonalAgentTaskActivity, PersonalAgentTaskInput } from "@eldstad/protocol";
import type { Pool, PoolClient } from "pg";
import { activityPreview, RequestError } from "./store.js";

type Profile = { name: string };
type RunInput = { idempotencyKey: string; question: string; origin?: PersonalAgentOrigin };
type RunOutput = { answer: string; sources?: PersonalAgentRun["sources"] } | { error: string };
type RunRow = {
  id: string;
  question: string;
  origin: PersonalAgentOrigin | null;
  status: PersonalAgentRun["status"];
  answer: string | null;
  error: string | null;
  sources: NonNullable<PersonalAgentRun["sources"]>;
  created_at: Date;
  task_id: string | null;
  task_name: string | null;
  scheduled_for: Date | null;
};

type TaskRow = {
  id: string;
  settings: PersonalAgentTaskInput;
  paused: boolean;
  next_run_at: Date | null;
  last_run_id: string | null;
  last_status: PersonalAgentRun["status"] | null;
  last_created_at: Date | null;
};

type NextTaskRun = (task: PersonalAgentTaskInput, after: Date) => Date | undefined;
type TaskCandidate = { id: string; workspace_id: string; user_id: string };

export type PersonalAgentJob = {
  id: string;
  workspaceId: string;
  userId: string;
  lease: string;
  question: string;
  origin?: PersonalAgentOrigin;
  taskChannelId?: string;
  scheduled?: PersonalAgentRun["scheduled"];
  scheduledSince?: string;
  scheduledUntil?: string;
};

const historyLimit = 50;
const pendingLimit = 3;
const taskLimit = 12;
const runFields = "id, question, origin, status, answer, error, sources, created_at, task_id, task_name, scheduled_for";
const tasksWithLastRun = `select task.id, task.settings, task.paused, task.next_run_at, task.last_run_id,
    run.status as last_status, run.created_at as last_created_at
  from personal_agent_tasks task
  left join personal_agent_runs run on run.id = task.last_run_id and run.workspace_id = task.workspace_id and run.user_id = task.user_id
  where task.workspace_id = $1 and task.user_id = $2 and task.deleted_at is null`;

function scheduleOf(row: Pick<RunRow, "task_id" | "task_name" | "scheduled_for">): PersonalAgentRun["scheduled"] {
  if (row.task_id && row.task_name && row.scheduled_for) {
    return { taskId: row.task_id, name: row.task_name, scheduledFor: row.scheduled_for.toISOString() };
  }
}

function runOf(row: RunRow): PersonalAgentRun {
  const scheduled = scheduleOf(row);
  return {
    id: row.id,
    question: row.question,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    ...(row.origin && { origin: row.origin }),
    ...(row.answer !== null && { answer: row.answer }),
    ...(row.error !== null && { error: row.error }),
    ...(row.sources.length > 0 && { sources: row.sources }),
    ...(scheduled && { scheduled }),
  };
}

function taskOf(row: TaskRow): PersonalAgentTask {
  return {
    ...row.settings,
    id: row.id,
    paused: row.paused,
    nextRunAt: row.next_run_at?.toISOString() ?? null,
    ...(row.last_run_id && row.last_status && row.last_created_at && {
      lastRun: { id: row.last_run_id, status: row.last_status, createdAt: row.last_created_at.toISOString() },
    }),
  };
}

function taskFingerprint({ name, instructions, recurrence, time, timeZone, date, weekday, channelId, notify }: PersonalAgentTaskInput) {
  return createHash("sha256").update(JSON.stringify([name, instructions, recurrence, time, timeZone, date, weekday, channelId, notify])).digest("hex");
}

function isSameRequest(row: RunRow, { question, origin }: RunInput) {
  return row.question === question && row.origin?.kind === origin?.kind && row.origin?.channelId === origin?.channelId
    && row.origin?.threadId === origin?.threadId;
}

export class PersonalAgentStore {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(use: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const value = await use(client);
      await client.query("commit");
      return value;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  private async memberWorkspace(client: PoolClient, userId: string): Promise<string> {
    const { rows: [member] } = await client.query<{ workspace_id: string }>(
      `select workspace_id from workspace_members
       where user_id = $1 and revoked_at is null and role in ('owner', 'admin', 'member')
       order by workspace_id limit 1 for share`, [userId],
    );
    if (!member) throw new RequestError(403, "Personal agents are available to workspace members.");
    return member.workspace_id;
  }

  private async lockAgent(client: PoolClient, workspaceId: string, userId: string) {
    const { rowCount } = await client.query(
      "select 1 from personal_agents where workspace_id = $1 and user_id = $2 for update", [workspaceId, userId],
    );
    return rowCount === 1;
  }

  private async pendingRuns(client: PoolClient, workspaceId: string, userId: string) {
    const { rows: [pending] } = await client.query<{ count: number }>(
      `select count(*)::int as count from personal_agent_runs
       where workspace_id = $1 and user_id = $2 and status in ('queued', 'running')`, [workspaceId, userId],
    );
    return pending.count;
  }

  private async readTask(client: PoolClient, workspaceId: string, userId: string, id: string, lock = false): Promise<TaskRow> {
    const { rows: [task] } = await client.query<TaskRow>(
      `${tasksWithLastRun} and task.id = $3${lock ? " for update of task" : ""}`, [workspaceId, userId, id],
    );
    if (!task) throw new RequestError(404, "Scheduled task not found.");
    return task;
  }

  async get(userId: string): Promise<{ agent: Profile | null; runs: PersonalAgentRun[] }> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const { rows: [agent] } = await client.query<Profile>(
        "select name from personal_agents where workspace_id = $1 and user_id = $2", [workspaceId, userId],
      );
      if (!agent) return { agent: null, runs: [] };
      const { rows } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs where workspace_id = $1 and user_id = $2
         order by created_at desc, id desc limit $3`, [workspaceId, userId, historyLimit],
      );
      return { agent, runs: rows.reverse().map(runOf) };
    });
  }

  async getRun(userId: string, runId: string): Promise<PersonalAgentRun> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const { rows: [run] } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs where workspace_id = $1 and user_id = $2 and id = $3`, [workspaceId, userId, runId],
      );
      if (!run) throw new RequestError(404, "Personal agent run not found.");
      return runOf(run);
    });
  }

  async save(userId: string, name: string): Promise<Profile> {
    const displayName = name.trim() || "Agent";
    if (displayName.length > 32 || displayName.includes("\0")) throw new RequestError(400, "Use an agent name up to 32 characters.");
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const { rows: [agent] } = await client.query<Profile>(
        `insert into personal_agents (workspace_id, user_id, name) values ($1, $2, $3)
         on conflict (workspace_id, user_id) do update set name = excluded.name returning name`,
        [workspaceId, userId, displayName],
      );
      return agent;
    });
  }

  async enqueue(userId: string, input: RunInput): Promise<PersonalAgentRun> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const owner = [workspaceId, userId];
      // Lock the personal agent so concurrent submissions share the same pending limit.
      if (!await this.lockAgent(client, workspaceId, userId)) throw new RequestError(409, "Set up your personal agent first.");
      const { rows: [existing] } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs where workspace_id = $1 and user_id = $2 and idempotency_key = $3`,
        [...owner, input.idempotencyKey],
      );
      if (existing) {
        if (!isSameRequest(existing, input)) throw new RequestError(409, "This request key was already used for a different question.");
        return runOf(existing);
      }
      if (await this.pendingRuns(client, workspaceId, userId) >= pendingLimit) {
        throw new RequestError(429, "Wait for one of your pending agent questions to finish.");
      }
      const { rows: [run] } = await client.query<RunRow>(
        `insert into personal_agent_runs (workspace_id, user_id, idempotency_key, question, origin)
         values ($1, $2, $3, $4, $5) returning ${runFields}`,
        [...owner, input.idempotencyKey, input.question, input.origin ?? null],
      );
      return runOf(run);
    });
  }

  async listTasks(userId: string): Promise<PersonalAgentTask[]> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const { rows } = await client.query<TaskRow>(
        `${tasksWithLastRun} order by task.paused, task.next_run_at nulls last, task.id`, [workspaceId, userId],
      );
      return rows.map(taskOf);
    });
  }

  async createTask(userId: string, input: PersonalAgentTaskInput, nextRunAt: Date | undefined, idempotencyKey: string): Promise<PersonalAgentTask> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      if (!await this.lockAgent(client, workspaceId, userId)) throw new RequestError(409, "Set up your personal agent first.");
      const hash = taskFingerprint(input);
      const { rows: [existing] } = await client.query<{ id: string; creation_hash: string; deleted_at: Date | null }>(
        `select id, creation_hash, deleted_at from personal_agent_tasks
         where workspace_id = $1 and user_id = $2 and creation_key = $3`, [workspaceId, userId, idempotencyKey],
      );
      if (existing) {
        if (existing.creation_hash !== hash || existing.deleted_at) throw new RequestError(409, "This task request has already been used.");
        return taskOf(await this.readTask(client, workspaceId, userId, existing.id));
      }
      if (!nextRunAt) throw new RequestError(400, "Choose a future run time for this task.");
      const { rows: [count] } = await client.query<{ count: number }>(
        `select count(*)::int as count from personal_agent_tasks
         where workspace_id = $1 and user_id = $2 and deleted_at is null`, [workspaceId, userId],
      );
      if (count.count >= taskLimit) throw new RequestError(429, `You can have up to ${taskLimit} scheduled tasks.`);
      const { rows: [task] } = await client.query<{ id: string }>(
        `insert into personal_agent_tasks (workspace_id, user_id, creation_key, creation_hash, settings, next_run_at)
         values ($1, $2, $3, $4, $5, $6) returning id`, [workspaceId, userId, idempotencyKey, hash, JSON.stringify(input), nextRunAt],
      );
      return taskOf(await this.readTask(client, workspaceId, userId, task.id));
    });
  }

  async updateTask(userId: string, id: string, input: PersonalAgentTaskInput, nextRunAt: Date): Promise<PersonalAgentTask> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      await this.lockAgent(client, workspaceId, userId);
      const task = await this.readTask(client, workspaceId, userId, id, true);
      await client.query(
        `update personal_agent_tasks set settings = $4, next_run_at = $5 where workspace_id = $1 and user_id = $2 and id = $3`,
        [workspaceId, userId, id, JSON.stringify(input), task.paused ? null : nextRunAt],
      );
      return taskOf(await this.readTask(client, workspaceId, userId, id));
    });
  }

  async setTaskPaused(userId: string, id: string, paused: boolean, nextRun?: NextTaskRun): Promise<PersonalAgentTask> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      await this.lockAgent(client, workspaceId, userId);
      const task = await this.readTask(client, workspaceId, userId, id, true);
      if (task.paused === paused) return taskOf(task);
      const { rows: [{ now }] } = await client.query<{ now: Date }>("select clock_timestamp() as now");
      const nextRunAt = paused ? undefined : nextRun?.(task.settings, now);
      if (!paused && !nextRunAt) throw new RequestError(409, "Edit the task to choose a future run before resuming.");
      await client.query(
        "update personal_agent_tasks set paused = $4, next_run_at = $5 where workspace_id = $1 and user_id = $2 and id = $3",
        [workspaceId, userId, id, paused, nextRunAt ?? null],
      );
      if (paused) await this.cancelTaskRuns(client, workspaceId, userId, id, "This task was paused.");
      return taskOf(await this.readTask(client, workspaceId, userId, id));
    });
  }

  async deleteTask(userId: string, id: string): Promise<void> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      await this.lockAgent(client, workspaceId, userId);
      const { rowCount } = await client.query(
        `update personal_agent_tasks set deleted_at = clock_timestamp(), next_run_at = null, settings = '{}'
         where workspace_id = $1 and user_id = $2 and id = $3 and deleted_at is null`, [workspaceId, userId, id],
      );
      if (rowCount !== 1) throw new RequestError(404, "Scheduled task not found.");
      await this.cancelTaskRuns(client, workspaceId, userId, id, "This task was removed.");
    });
  }

  private async cancelTaskRuns(client: PoolClient, workspaceId: string, userId: string, id: string, error: string) {
    await client.query(
      `update personal_agent_runs set status = 'failed', error = $4, claim_id = null, claim_until = null, task_finished_at = clock_timestamp()
       where workspace_id = $1 and user_id = $2 and task_id = $3 and status in ('queued', 'running')`, [workspaceId, userId, id, error],
    );
  }

  async enqueueDueTasks(nextRun: NextTaskRun): Promise<number> {
    const { rows } = await this.pool.query<TaskCandidate>(
      `select task.id, task.workspace_id, task.user_id
       from personal_agent_tasks task join workspace_members member using (workspace_id, user_id)
       left join personal_agent_runs last_run on last_run.id = task.last_run_id
       where task.next_run_at <= statement_timestamp()
         and member.revoked_at is null and member.role in ('owner', 'admin', 'member')
         and (last_run.id is null or last_run.status not in ('queued', 'running'))
         and (select count(*) from personal_agent_runs run where run.workspace_id = task.workspace_id and run.user_id = task.user_id
           and run.status in ('queued', 'running')) < $1
       order by task.next_run_at, task.id limit 24`, [pendingLimit],
    );
    let queued = 0;
    for (const { id, workspace_id: workspaceId, user_id: userId } of rows) {
      const inserted = await this.transaction(async (client) => {
        const { rowCount } = await client.query(
          `select 1 from workspace_members where workspace_id = $1 and user_id = $2 and revoked_at is null
           and role in ('owner', 'admin', 'member') for share`, [workspaceId, userId],
        );
        if (!rowCount || !await this.lockAgent(client, workspaceId, userId)) return false;
        const { rows: [task] } = await client.query<TaskRow & { now: Date }>(
          `select due.*, clock_timestamp() as now from (${tasksWithLastRun} and task.id = $3
             and task.next_run_at <= clock_timestamp() for update of task) due`, [workspaceId, userId, id],
        );
        if (!task?.next_run_at || task.last_status === "queued" || task.last_status === "running"
          || await this.pendingRuns(client, workspaceId, userId) >= pendingLimit) return false;
        const { settings } = task;
        const following = settings.recurrence === "once" ? undefined : nextRun(settings, task.now);
        if (settings.recurrence !== "once" && (!following || following <= task.now)) {
          throw new Error("The next recurring task occurrence must be after the scheduler clock.");
        }
        const { rows: [run] } = await client.query<{ id: string }>(
          `insert into personal_agent_runs (workspace_id, user_id, idempotency_key, question,
             task_id, task_name, task_channel_id, task_notify, scheduled_for, scheduled_since)
           values ($1, $2, gen_random_uuid(), $3, $4, $5, $6, $7, $8,
             (select max(previous.created_at) from personal_agent_runs previous
              where previous.workspace_id = $1 and previous.user_id = $2 and previous.task_id = $4
                and previous.status = 'succeeded' and previous.question = $3
                and previous.task_channel_id is not distinct from $6 and previous.scheduled_for < $8))
           returning id`, [workspaceId, userId, settings.instructions, id, settings.name,
            settings.channelId ?? null, settings.notify, task.next_run_at],
        );
        await client.query(
          `update personal_agent_tasks set next_run_at = $4, last_run_id = $5 where workspace_id = $1 and user_id = $2 and id = $3`,
          [workspaceId, userId, id, following ?? null, run.id],
        );
        return true;
      });
      if (inserted) queued += 1;
    }
    return queued;
  }

  async taskActivity(userId: string): Promise<PersonalAgentTaskActivity[]> {
    const { rows } = await this.pool.query<{ id: string; task_name: string; task_finished_at: Date; answer: string; unread: boolean }>(
      `select run.id, run.task_name, run.task_finished_at, left(run.answer, 240) as answer, run.task_activity_read_at is null as unread
       from personal_agent_runs run join (
         select workspace_id, user_id from workspace_members
         where user_id = $1 and revoked_at is null and role in ('owner', 'admin', 'member')
         order by workspace_id limit 1
       ) member using (workspace_id, user_id)
       where run.task_notify and run.status = 'succeeded'
       order by run.task_finished_at desc, run.id desc limit $2`, [userId, historyLimit],
    );
    return rows.map(({ id, task_name, task_finished_at, answer, unread }) => {
      const preview = activityPreview(answer, 160);
      return { runId: id, name: task_name, ...(preview && { preview }), createdAt: task_finished_at.toISOString(), unread };
    });
  }

  async markTaskActivityRead(userId: string, runId: string): Promise<void> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const { rowCount } = await client.query(
        `update personal_agent_runs set task_activity_read_at = coalesce(task_activity_read_at, clock_timestamp())
         where workspace_id = $1 and user_id = $2 and id = $3 and task_notify and status = 'succeeded'`, [workspaceId, userId, runId],
      );
      if (rowCount !== 1) throw new RequestError(404, "Scheduled task activity not found.");
    });
  }

  async claim(): Promise<PersonalAgentJob | undefined> {
    type ClaimRow = Omit<PersonalAgentJob, "origin" | "taskChannelId" | "scheduled" | "scheduledSince" | "scheduledUntil">
      & Pick<RunRow, "origin" | "task_id" | "task_name" | "scheduled_for" | "created_at">
      & { task_channel_id: string | null; scheduled_since: Date | null };
    const { rows: [job] } = await this.pool.query<ClaimRow>(
      `with candidate as (
         select run.id
         from personal_agent_runs run
         join workspace_members member using (workspace_id, user_id)
         where member.revoked_at is null and member.role in ('owner', 'admin', 'member')
           and (run.status = 'running' and run.claim_until <= clock_timestamp()
             or run.status = 'queued' and not exists (
               select 1 from personal_agent_runs earlier
               where earlier.workspace_id = run.workspace_id and earlier.user_id = run.user_id
                 and (earlier.status = 'running' or earlier.status = 'queued' and
                   (earlier.created_at, earlier.id) < (run.created_at, run.id))))
         order by run.created_at, run.id limit 1 for update of run skip locked
       )
       update personal_agent_runs run set status = 'running', claim_id = gen_random_uuid(),
         claim_until = clock_timestamp() + interval '150 seconds'
       from candidate where run.id = candidate.id
         and (run.status = 'queued' or run.status = 'running' and run.claim_until <= clock_timestamp())
       returning run.id, run.workspace_id as "workspaceId", run.user_id as "userId", run.claim_id as lease,
         run.question, run.origin, run.task_id, run.task_name, run.task_channel_id, run.scheduled_for, run.scheduled_since, run.created_at`,
    );
    if (!job) return;
    const scheduled = scheduleOf(job);
    return {
      id: job.id, workspaceId: job.workspaceId, userId: job.userId, lease: job.lease, question: job.question,
      ...(job.origin && { origin: job.origin }),
      ...(scheduled && { scheduled, taskChannelId: job.task_channel_id ?? undefined,
        scheduledSince: job.scheduled_since?.toISOString(), scheduledUntil: job.created_at.toISOString() }),
    };
  }

  async mayRun(job: PersonalAgentJob): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `select 1 from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       where run.id = $1 and run.workspace_id = $2 and run.user_id = $3 and run.claim_id = $4
         and run.status = 'running' and run.claim_until > clock_timestamp()
         and member.revoked_at is null and member.role in ('owner', 'admin', 'member')`,
      [job.id, job.workspaceId, job.userId, job.lease],
    );
    return rowCount === 1;
  }

  async previousQuestions(job: PersonalAgentJob): Promise<string[]> {
    const { rows } = await this.pool.query<{ question: string }>(
      `select left(earlier.question, 2000) as question
       from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       join personal_agent_runs earlier using (workspace_id, user_id)
       where run.id = $1 and run.workspace_id = $2 and run.user_id = $3 and run.claim_id = $4
         and run.status = 'running' and run.claim_until > clock_timestamp() and run.origin is null
         and member.revoked_at is null and member.role in ('owner', 'admin', 'member')
         and earlier.status = 'succeeded' and earlier.origin is null and earlier.task_id is null
         and (earlier.created_at, earlier.id) < (run.created_at, run.id)
       order by earlier.created_at desc, earlier.id desc limit 4`,
      [job.id, job.workspaceId, job.userId, job.lease],
    );
    return rows.reverse().map(({ question }) => question);
  }

  async finish(job: PersonalAgentJob, output: RunOutput): Promise<boolean> {
    const success = "answer" in output;
    const { rowCount } = await this.pool.query(
      `with active_member as materialized (
         select workspace_id, user_id from workspace_members
         where workspace_id = $2 and user_id = $3 and revoked_at is null and role in ('owner', 'admin', 'member') for share
       )
       update personal_agent_runs run set status = $5, answer = $6, sources = $7, error = $8,
         claim_id = null, claim_until = null, task_finished_at = case when run.task_id is not null then clock_timestamp() end
       from active_member member
       where run.id = $1 and run.workspace_id = member.workspace_id and run.user_id = member.user_id
         and run.claim_id = $4 and run.status = 'running' and run.claim_until > clock_timestamp()`,
      [job.id, job.workspaceId, job.userId, job.lease, success ? "succeeded" : "failed",
        success ? output.answer : null, JSON.stringify(success ? output.sources ?? [] : []), success ? null : output.error],
    );
    return rowCount === 1;
  }
}
