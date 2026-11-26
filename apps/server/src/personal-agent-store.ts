import type { PersonalAgentOrigin, PersonalAgentRun } from "@eldstad/protocol";
import type { Pool, PoolClient } from "pg";
import { RequestError } from "./store.js";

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
};

export type PersonalAgentJob = {
  id: string;
  workspaceId: string;
  userId: string;
  lease: string;
  question: string;
  origin?: PersonalAgentOrigin;
};

const historyLimit = 50;
const pendingLimit = 3;
const runFields = "id, question, origin, status, answer, error, sources, created_at";

function runOf(row: RunRow): PersonalAgentRun {
  return {
    id: row.id,
    question: row.question,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    ...(row.origin && { origin: row.origin }),
    ...(row.answer !== null && { answer: row.answer }),
    ...(row.error !== null && { error: row.error }),
    ...(row.sources.length > 0 && { sources: row.sources }),
  };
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
      const { rowCount } = await client.query(
        "select 1 from personal_agents where workspace_id = $1 and user_id = $2 for update", owner,
      );
      if (rowCount === 0) throw new RequestError(409, "Set up your personal agent first.");
      const { rows: [existing] } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs where workspace_id = $1 and user_id = $2 and idempotency_key = $3`,
        [...owner, input.idempotencyKey],
      );
      if (existing) {
        if (!isSameRequest(existing, input)) throw new RequestError(409, "This request key was already used for a different question.");
        return runOf(existing);
      }
      const { rows: [pending] } = await client.query<{ count: number }>(
        `select count(*)::int as count from personal_agent_runs
         where workspace_id = $1 and user_id = $2 and status in ('queued', 'running')`, owner,
      );
      if (pending.count >= pendingLimit) throw new RequestError(429, "Wait for one of your pending agent questions to finish.");
      const { rows: [run] } = await client.query<RunRow>(
        `insert into personal_agent_runs (workspace_id, user_id, idempotency_key, question, origin)
         values ($1, $2, $3, $4, $5) returning ${runFields}`,
        [...owner, input.idempotencyKey, input.question, input.origin ?? null],
      );
      return runOf(run);
    });
  }

  async claim(): Promise<PersonalAgentJob | undefined> {
    const { rows: [job] } = await this.pool.query<Omit<PersonalAgentJob, "origin"> & { origin: PersonalAgentOrigin | null }>(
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
         run.question, run.origin`,
    );
    if (!job) return;
    const { origin, ...claimed } = job;
    return { ...claimed, ...(origin && { origin }) };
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
         and earlier.status = 'succeeded' and earlier.origin is null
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
         claim_id = null, claim_until = null
       from active_member member
       where run.id = $1 and run.workspace_id = member.workspace_id and run.user_id = member.user_id
         and run.claim_id = $4 and run.status = 'running' and run.claim_until > clock_timestamp()`,
      [job.id, job.workspaceId, job.userId, job.lease, success ? "succeeded" : "failed",
        success ? output.answer : null, JSON.stringify(success ? output.sources ?? [] : []), success ? null : output.error],
    );
    return rowCount === 1;
  }
}
