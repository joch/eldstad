import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentApprovalDraftEdits, AgentToolApproval, BuiltInAgentConfig, BuiltInAgentConnectorInput, PersonalAgentOrigin, PersonalAgentRun, PersonalAgentTask,
  PersonalAgentTaskActivity, PersonalAgentTaskInput, PersonalAgentWritingDraft, PersonalAgentWritingDraftContent } from "@eldstad/protocol";
import type { Pool, PoolClient } from "pg";
import type { McpApprovalAction } from "./mcp-agent-approval.js";
import { approvalDraftEditsAreValid, approvalSummary, changedApproval, decidedCheckpoint, expiredApproval, invalidApprovalDraft, missingApprovalDraft, uncertainAction,
  type ApprovalCheckpoint, type ApprovalDecision, type ApprovalRecord } from "./mcp-agent-approval-store.js";
import { activityPreview, RequestError } from "./store.js";

type Profile = { name: string };
type RunInput = { idempotencyKey: string; question: string; origin?: PersonalAgentOrigin; draftId?: string };
type RunOutput = {
  answer: string; sources?: PersonalAgentRun["sources"]; connectorGrants?: readonly PersonalConnectorGrant[];
  exchangeContext?: PersonalExchangeContext;
  writingDraft?: PersonalAgentWritingDraftContent; writingDraftStartsNew?: boolean;
} | { error: string; retryable?: boolean };
type RunRow = {
  id: string;
  question: string;
  origin: PersonalAgentOrigin | null;
  status: PersonalAgentRun["status"];
  answer: string | null;
  error: string | null;
  retryable: boolean;
  sources: NonNullable<PersonalAgentRun["sources"]>;
  created_at: Date;
  task_id: string | null;
  task_name: string | null;
  scheduled_for: Date | null;
  manually_triggered: boolean;
  writing_draft: PersonalAgentWritingDraft | null;
  writing_draft_input: PersonalAgentWritingDraft | null;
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
  writingDraft?: PersonalAgentWritingDraft;
};

export type PersonalConnectorRecord = {
  url: string;
  position: number;
  tools: string[];
  token: string | null;
  oauth_state: string | null;
  oauth_needs_reconnect: boolean;
  revision: string;
};

export type PersonalConnectorGrant = Pick<PersonalConnectorRecord, "url" | "revision">;
export type PersonalExchangeContext = { messageIds: string[]; connectorGrants: PersonalConnectorGrant[] };
type PreviousExchange = {
  question: string; answer: string; created_at: Date;
  sources: NonNullable<PersonalAgentRun["sources"]>; exchange_context: PersonalExchangeContext | null;
};
type PersonalOAuthStatus = "pending" | "connected" | "failed";
type PersonalOAuthFlow = { id: string; url: string; secret: string | null; status: PersonalOAuthStatus | "exchanging" };
export type PersonalAgentOAuthBinding = { userId: string; url: string } &
  ({ flowId: string } | { workspaceId?: string; revision?: string });
type OAuthChange<T> = { value: T; secret?: string; reconnect?: true };

const historyLimit = 50;
const recentScheduledActivity = `
  from personal_agent_runs run join (
    select workspace_id, user_id from workspace_members
    where user_id = $1 and revoked_at is null and role in ('owner', 'admin', 'member')
    order by workspace_id limit 1
  ) member using (workspace_id, user_id)
  where run.task_notify and run.status = 'succeeded'
  order by run.task_finished_at desc, run.id desc limit $2`;
const pendingLimit = 3;
const taskLimit = 12;
const connectorFields = "url, position, tools, token, oauth_state, oauth_needs_reconnect, revision";
const activePersonalAgentRun = `
  run.id = $1 and run.workspace_id = $2 and run.user_id = $3 and run.claim_id = $4
  and run.status = 'running' and run.claim_until > clock_timestamp()
  and member.revoked_at is null and member.role in ('owner', 'admin', 'member')`;

const runFields = "id, question, origin, status, answer, error, retryable, sources, created_at, task_id, task_name, scheduled_for, manually_triggered, writing_draft";
const tasksWithLastRun = `select task.id, task.settings, task.paused, task.next_run_at, task.last_run_id,
    run.status as last_status, run.created_at as last_created_at
  from personal_agent_tasks task
  left join personal_agent_runs run on run.id = task.last_run_id and run.workspace_id = task.workspace_id and run.user_id = task.user_id
  where task.workspace_id = $1 and task.user_id = $2 and task.deleted_at is null`;

function scheduleOf(row: Pick<RunRow, "task_id" | "task_name" | "scheduled_for" | "manually_triggered">): PersonalAgentRun["scheduled"] {
  if (row.task_id && row.task_name && row.scheduled_for) {
    return { taskId: row.task_id, name: row.task_name, scheduledFor: row.scheduled_for.toISOString(),
      ...(row.manually_triggered && { trigger: "manual" }) };
  }
}

function runOf(row: RunRow, approval?: AgentToolApproval): PersonalAgentRun {
  const scheduled = scheduleOf(row);
  return {
    id: row.id,
    question: row.question,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    ...(row.origin && { origin: row.origin }),
    ...(row.answer !== null && { answer: row.answer }),
    ...(row.error !== null && { error: row.error }),
    ...(row.retryable && { retryable: true }),
    ...(row.sources.length > 0 && { sources: row.sources }),
    ...(scheduled && { scheduled }),
    ...(row.writing_draft && { writingDraft: row.writing_draft }),
    ...(row.status === "waiting_approval" && approval && { approval }),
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

function isSameRequest(row: RunRow, { question, origin, draftId }: RunInput) {
  return !row.task_id && row.question === question && sameOriginScope(row.origin, origin) && row.origin?.messageId === origin?.messageId
    && row.writing_draft_input?.id === draftId;
}

function sameOriginScope(left: PersonalAgentOrigin | null | undefined, right: PersonalAgentOrigin | null | undefined) {
  return left?.kind === right?.kind && left?.channelId === right?.channelId && left?.threadId === right?.threadId
    && left?.surface === right?.surface;
}

function connectorConfigs(rows: PersonalConnectorRecord[]): BuiltInAgentConfig["connectors"] {
  return rows.map(({ url, tools, token, oauth_state, oauth_needs_reconnect }) => ({
    url, tools, hasToken: Boolean(token),
    ...(oauth_state && { oauthStatus: oauth_needs_reconnect ? "reconnect" : "connected" }),
  }));
}

const connectorChangedMessage = "Your MCP connections changed. Try again.";
const connectorChanged = () => new RequestError(409, connectorChangedMessage);
const flowNotFound = () => new RequestError(404, "MCP authorization not found.");
const draftNotFound = () => new RequestError(404, "Draft not found.");
const draftChanged = "The draft changed. Your latest edits are still there.";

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
       where workspace_id = $1 and user_id = $2 and status in ('queued', 'running', 'waiting_approval')`, [workspaceId, userId],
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
      const approvals = await this.listPersonalApprovals(client, workspaceId, userId,
        rows.filter(({ status }) => status === "waiting_approval").map(({ id }) => id));
      return { agent, runs: rows.reverse().map((run) => runOf(run, approvals.get(run.id))) };
    });
  }

  async getRun(userId: string, runId: string): Promise<PersonalAgentRun> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const { rows: [run] } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs where workspace_id = $1 and user_id = $2 and id = $3`, [workspaceId, userId, runId],
      );
      if (!run) throw new RequestError(404, "Personal agent run not found.");
      const approval = run.status === "waiting_approval"
        ? (await this.listPersonalApprovals(client, workspaceId, userId, [run.id])).get(run.id) : undefined;
      return runOf(run, approval);
    });
  }

  async changeRun(userId: string, runId: string, action: "cancel" | "retry"): Promise<PersonalAgentRun> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const notFound = () => new RequestError(404, "Personal agent run not found.");
      if (!await this.lockAgent(client, workspaceId, userId)) throw notFound();
      const { rows: [run] } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs
         where workspace_id = $1 and user_id = $2 and id = $3 and task_id is null for update`, [workspaceId, userId, runId],
      );
      if (!run) throw notFound();
      if (action === "cancel") {
        if (run.status === "cancelled") return runOf(run);
        if (run.status !== "queued" && run.status !== "running" && run.status !== "waiting_approval") {
          throw new RequestError(409, "This agent run has already changed.");
        }
      } else {
        if (run.status === "failed" && await this.hasStartedPersonalAction(client, runId)) throw new RequestError(409, uncertainAction);
        if (run.status !== "failed" || !run.retryable) throw new RequestError(409, "This agent run cannot be retried.");
        if (await this.pendingRuns(client, workspaceId, userId) >= pendingLimit) {
          throw new RequestError(429, "Wait for one of your pending agent questions to finish.");
        }
      }
      const { rows: [updated] } = await client.query<RunRow>(
        `update personal_agent_runs set status = $2, error = null, retryable = false, claim_id = null, claim_until = null
         where id = $1 returning ${runFields}`, [runId, action === "cancel" ? "cancelled" : "queued"],
      );
      await this.closePersonalApprovals(client, [runId]);
      return runOf(updated);
    });
  }

  private async readWritingDraft(client: PoolClient, workspaceId: string, userId: string, draftId: string) {
    const { rows: [row] } = await client.query<{ origin: RunRow["origin"]; writing_draft: PersonalAgentWritingDraft }>(
      `select origin, writing_draft from personal_agent_runs
       where workspace_id = $1 and user_id = $2 and id = $3 and status = 'succeeded' and writing_draft is not null`,
      [workspaceId, userId, draftId],
    );
    return row;
  }

  private async replaceWritingDraft(client: PoolClient, workspaceId: string, userId: string, draft: PersonalAgentWritingDraft) {
    const { rowCount } = await client.query(
      `update personal_agent_runs set writing_draft = $4
       where workspace_id = $1 and user_id = $2 and id = $3 and status = 'succeeded'
         and writing_draft->>'revision' = $5`,
      [workspaceId, userId, draft.id, draft, String(draft.revision - 1)],
    );
    if (rowCount !== 1) throw new RequestError(409, draftChanged);
  }

  async getWritingDraft(userId: string, draftId: string): Promise<PersonalAgentWritingDraft> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const draft = (await this.readWritingDraft(client, workspaceId, userId, draftId))?.writing_draft;
      if (!draft) throw draftNotFound();
      return draft;
    });
  }

  async editWritingDraft(userId: string, draftId: string, expectedRevision: number, text: string): Promise<PersonalAgentWritingDraft> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      if (!await this.lockAgent(client, workspaceId, userId)) throw draftNotFound();
      const current = (await this.readWritingDraft(client, workspaceId, userId, draftId))?.writing_draft;
      if (!current) throw draftNotFound();
      if (current.text === text) return current;
      if (current.revision !== expectedRevision) throw new RequestError(409, draftChanged);
      const updated = { ...current, text, revision: current.revision + 1 };
      await this.replaceWritingDraft(client, workspaceId, userId, updated);
      return updated;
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

  private async personalConnectorWorkspace(client: PoolClient, userId: string, lock = false) {
    const workspaceId = await this.memberWorkspace(client, userId);
    const agentExists = lock ? await this.lockAgent(client, workspaceId, userId) : Boolean((await client.query(
      "select 1 from personal_agents where workspace_id = $1 and user_id = $2", [workspaceId, userId],
    )).rowCount);
    if (!agentExists) throw new RequestError(409, "Set up your personal agent first.");
    return workspaceId;
  }

  private async connectorRows(client: PoolClient, workspaceId: string, userId: string, lock = false) {
    const { rows } = await client.query<PersonalConnectorRecord>(
      `select ${connectorFields} from personal_agent_connectors
       where workspace_id = $1 and user_id = $2 order by position${lock ? " for update" : ""}`, [workspaceId, userId],
    );
    return rows;
  }

  async personalConnectorConfigs(userId: string): Promise<BuiltInAgentConfig["connectors"]> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId);
      return connectorConfigs(await this.connectorRows(client, workspaceId, userId));
    });
  }

  async personalConnectorCredentials(userId: string, url: string): Promise<PersonalConnectorRecord | undefined> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId);
      const { rows: [connector] } = await client.query<PersonalConnectorRecord>(
        `select ${connectorFields} from personal_agent_connectors where workspace_id = $1 and user_id = $2 and url = $3`,
        [workspaceId, userId, url],
      );
      return connector;
    });
  }

  async requirePersonalConnectorAccess(userId: string, expected?: PersonalConnectorGrant): Promise<void> {
    if (!expected) {
      await this.transaction((client) => this.personalConnectorWorkspace(client, userId));
      return;
    }
    const saved = await this.personalConnectorCredentials(userId, expected.url);
    if (saved?.revision !== expected.revision) throw connectorChanged();
  }

  async setPersonalConnectors(userId: string, input: BuiltInAgentConnectorInput[],
    expectedRevisions?: ReadonlyMap<string, string | null>): Promise<BuiltInAgentConfig["connectors"]> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId, true);
      const owner = [workspaceId, userId];
      const current = await this.connectorRows(client, workspaceId, userId, true);
      const savedByUrl = new Map(current.map((connector) => [connector.url, connector]));
      if (expectedRevisions && [...expectedRevisions].some(([url, revision]) => (savedByUrl.get(url)?.revision ?? null) !== revision)) {
        throw connectorChanged();
      }
      const updated: PersonalConnectorRecord[] = [];
      for (const [position, { url, tools, token, auth, oauthFlowId }] of input.entries()) {
        const saved = savedByUrl.get(url);
        let oauthState = auth === "oauth" || (auth === undefined && !token) ? saved?.oauth_state ?? null : null;
        let reconnect = Boolean(oauthState && saved?.oauth_needs_reconnect);
        if (oauthFlowId) {
          const flow = await this.connectedPersonalOAuthFlow(client, workspaceId, { userId, url, flowId: oauthFlowId });
          if (!flow?.secret) throw new RequestError(422, "Connect this MCP server with OAuth before saving it.");
          oauthState = flow.secret;
          reconnect = false;
          await client.query("delete from personal_agent_oauth_flows where id = $1", [flow.id]);
        }
        if (auth === "oauth" && !oauthState) throw new RequestError(422, "Connect this MCP server with OAuth before saving it.");
        const bearer = auth === "none" || oauthState ? null : token ?? saved?.token ?? null;
        if (auth === "bearer" && !bearer) throw new RequestError(422, "Enter a bearer token for this MCP server.");

        // Keep an unchanged grant usable by a running request, even when servers are reordered.
        const unchanged = saved && !oauthFlowId && saved.token === bearer && saved.oauth_state === oauthState &&
          isDeepStrictEqual(saved.tools, tools);
        updated.push({
          url, position, tools, token: bearer, oauth_state: oauthState, oauth_needs_reconnect: reconnect,
          revision: unchanged ? saved.revision : randomUUID(),
        });
      }
      if (!isDeepStrictEqual(current, updated)) {
        await client.query("delete from personal_agent_connectors where workspace_id = $1 and user_id = $2", owner);
        for (const { url, position, tools, token, oauth_state, oauth_needs_reconnect, revision } of updated) {
          await client.query(
            `insert into personal_agent_connectors (workspace_id, user_id, ${connectorFields})
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [...owner, url, position, tools, token, oauth_state, oauth_needs_reconnect, revision],
          );
        }
        const { rows: stale } = await client.query<{ id: string }>(
          `update personal_agent_runs run set status = 'failed', error = $3,
             task_finished_at = case when task_id is not null then clock_timestamp() end
           where run.workspace_id = $1 and run.user_id = $2 and run.status in ('waiting_approval', 'queued')
             and exists (
               select 1 from agent_tool_approvals approval
               where approval.personal_run_id = run.id and approval.decision in ('pending', 'approved', 'declined')
                 and not exists (
                   select 1 from personal_agent_connectors connector where connector.workspace_id = run.workspace_id
                     and connector.user_id = run.user_id and connector.url = approval.action->>'serverUrl'
                     and connector.revision = approval.connector_revision))
           returning id`, [...owner, changedApproval],
        );
        await this.closePersonalApprovals(client, stale.map(({ id }) => id));
      }
      return connectorConfigs(updated);
    });
  }

  async createPersonalOAuthFlow({ userId, stateDigest, url, secret }: {
    userId: string; stateDigest: string; url: string; secret: string;
  }): Promise<string> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId);
      await client.query("delete from personal_agent_oauth_flows where expires_at <= clock_timestamp()");
      const { rows: [flow] } = await client.query<{ id: string }>(
        `insert into personal_agent_oauth_flows (workspace_id, user_id, state_digest, url, status, secret, expires_at)
         values ($1, $2, $3, $4, 'pending', $5, clock_timestamp() + interval '15 minutes') returning id`,
        [workspaceId, userId, stateDigest, url, secret],
      );
      return flow.id;
    });
  }

  async claimPersonalOAuthFlow(userId: string, stateDigest: string): Promise<{ id: string; url: string; secret: string }> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId);
      const { rows: [flow] } = await client.query<Pick<PersonalOAuthFlow, "id" | "url" | "secret">>(
        `update personal_agent_oauth_flows set status = 'exchanging'
         where workspace_id = $1 and user_id = $2 and state_digest = $3
           and status = 'pending' and expires_at > clock_timestamp() returning id, url, secret`,
        [workspaceId, userId, stateDigest],
      );
      if (!flow?.secret) throw flowNotFound();
      return { ...flow, secret: flow.secret };
    });
  }

  async finishPersonalOAuthFlow(userId: string, flowId: string, secret: string | null): Promise<boolean> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId);
      const { rowCount } = await client.query(
        `update personal_agent_oauth_flows set status = $4, secret = $5
         where workspace_id = $1 and user_id = $2 and id = $3
           and status = 'exchanging' and expires_at > clock_timestamp()`,
        [workspaceId, userId, flowId, secret ? "connected" : "failed", secret],
      );
      return rowCount === 1;
    });
  }

  async personalOAuthStatus(userId: string, flowId: string): Promise<PersonalOAuthStatus> {
    return this.transaction(async (client) => {
      const workspaceId = await this.personalConnectorWorkspace(client, userId);
      const { rows: [flow] } = await client.query<Pick<PersonalOAuthFlow, "status">>(
        `select status from personal_agent_oauth_flows where workspace_id = $1 and user_id = $2
         and id = $3 and expires_at > clock_timestamp()`, [workspaceId, userId, flowId],
      );
      if (!flow) throw flowNotFound();
      return flow.status === "exchanging" ? "pending" : flow.status;
    });
  }

  private async connectedPersonalOAuthFlow(client: PoolClient, workspaceId: string,
    { userId, url, flowId }: Extract<PersonalAgentOAuthBinding, { flowId: string }>) {
    const { rows: [flow] } = await client.query<Pick<PersonalOAuthFlow, "id" | "secret">>(
      `select id, secret from personal_agent_oauth_flows where workspace_id = $1 and user_id = $2
       and id = $3 and url = $4 and status = 'connected' and expires_at > clock_timestamp() for update`,
      [workspaceId, userId, flowId, url],
    );
    return flow;
  }

  async withPersonalAgentOAuth<T>(binding: PersonalAgentOAuthBinding,
    change: (secret: string | null, reconnect: boolean) => Promise<OAuthChange<T>>): Promise<T> {
    return this.transaction(async (client) => {
      await client.query("set local lock_timeout = '4s'");
      const workspaceId = await this.personalConnectorWorkspace(client, binding.userId);
      if ("flowId" in binding) {
        const flow = await this.connectedPersonalOAuthFlow(client, workspaceId, binding);
        if (!flow?.secret) throw flowNotFound();
        const result = await change(flow.secret, false);
        if (result.secret || result.reconnect) await client.query(
          "update personal_agent_oauth_flows set status = $2, secret = $3 where id = $1",
          [flow.id, result.reconnect ? "failed" : "connected", result.reconnect ? null : result.secret],
        );
        return result.value;
      }
      if (binding.workspaceId && binding.workspaceId !== workspaceId) throw connectorChanged();
      const owner = [workspaceId, binding.userId, binding.url];
      // Serialize rotating refresh tokens with other refreshes and settings saves.
      const { rows: [saved] } = await client.query<Pick<PersonalConnectorRecord, "revision" | "oauth_state" | "oauth_needs_reconnect">>(
        `select revision, oauth_state, oauth_needs_reconnect from personal_agent_connectors
         where workspace_id = $1 and user_id = $2 and url = $3 for update`, owner,
      );
      if (binding.revision && saved?.revision !== binding.revision) throw connectorChanged();
      const result = await change(saved?.oauth_state ?? null, saved?.oauth_needs_reconnect ?? false);
      if (saved?.oauth_state && (result.secret || result.reconnect)) {
        await client.query(
          `update personal_agent_connectors set oauth_state = coalesce($4, oauth_state), oauth_needs_reconnect = $5
           where workspace_id = $1 and user_id = $2 and url = $3`,
          [...owner, result.secret, Boolean(result.reconnect)],
        );
      }
      return result.value;
    });
  }

  async enqueue(userId: string, input: RunInput): Promise<PersonalAgentRun> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      const owner = [workspaceId, userId];
      // Lock the personal agent so concurrent submissions share the same pending limit.
      if (!await this.lockAgent(client, workspaceId, userId)) throw new RequestError(409, "Set up your personal agent first.");
      const { rows: [existing] } = await client.query<RunRow>(
        `select ${runFields}, writing_draft_input from personal_agent_runs
         where workspace_id = $1 and user_id = $2 and idempotency_key = $3`,
        [...owner, input.idempotencyKey],
      );
      if (existing) {
        if (!isSameRequest(existing, input)) throw new RequestError(409, "This request key was already used for a different question.");
        const approval = existing.status === "waiting_approval"
          ? (await this.listPersonalApprovals(client, workspaceId, userId, [existing.id])).get(existing.id) : undefined;
        return runOf(existing, approval);
      }
      if (await this.pendingRuns(client, workspaceId, userId) >= pendingLimit) {
        throw new RequestError(429, "Wait for one of your pending agent questions to finish.");
      }
      const draft = input.draftId ? await this.readWritingDraft(client, workspaceId, userId, input.draftId) : undefined;
      if (input.draftId && (!draft || !sameOriginScope(draft.origin, input.origin))) throw draftNotFound();
      const { rows: [run] } = await client.query<RunRow>(
        `insert into personal_agent_runs (workspace_id, user_id, idempotency_key, question, origin, writing_draft_input)
         values ($1, $2, $3, $4, $5, $6) returning ${runFields}`,
        [...owner, input.idempotencyKey, input.question, input.origin ?? null, draft?.writing_draft ?? null],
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

  async runTaskNow(userId: string, id: string, idempotencyKey: string): Promise<{ task: PersonalAgentTask; run: PersonalAgentRun }> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      if (!await this.lockAgent(client, workspaceId, userId)) throw new RequestError(404, "Workflow not found.");
      const task = await this.readTask(client, workspaceId, userId, id, true);
      const { rows: [existing] } = await client.query<RunRow>(
        `select ${runFields} from personal_agent_runs
         where workspace_id = $1 and user_id = $2 and idempotency_key = $3`, [workspaceId, userId, idempotencyKey],
      );
      if (existing) {
        if (existing.task_id !== id || !existing.manually_triggered) {
          throw new RequestError(409, "This request key was already used for a different run.");
        }
        const approval = existing.status === "waiting_approval"
          ? (await this.listPersonalApprovals(client, workspaceId, userId, [existing.id])).get(existing.id) : undefined;
        return { task: taskOf(task), run: runOf(existing, approval) };
      }
      if (task.last_status === "queued" || task.last_status === "running" || task.last_status === "waiting_approval") {
        throw new RequestError(409, "This workflow already has an active run.");
      }
      if (await this.pendingRuns(client, workspaceId, userId) >= pendingLimit) {
        throw new RequestError(429, "Wait for one of your pending agent runs to finish.");
      }
      const { settings } = task;
      const { rows: [run] } = await client.query<RunRow>(
        `insert into personal_agent_runs (workspace_id, user_id, idempotency_key, question,
           task_id, task_name, task_channel_id, task_notify, scheduled_for, manually_triggered)
         values ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp(), true) returning ${runFields}`,
        [workspaceId, userId, idempotencyKey, settings.instructions, task.id, settings.name, settings.channelId ?? null, settings.notify],
      );
      await client.query("update personal_agent_tasks set last_run_id = $4 where workspace_id = $1 and user_id = $2 and id = $3",
        [workspaceId, userId, id, run.id]);
      return { task: taskOf(await this.readTask(client, workspaceId, userId, id)), run: runOf(run) };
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
      if (!nextRunAt && input.recurrence !== "manual") throw new RequestError(400, "Choose a future run time for this task.");
      const { rows: [count] } = await client.query<{ count: number }>(
        `select count(*)::int as count from personal_agent_tasks
         where workspace_id = $1 and user_id = $2 and deleted_at is null`, [workspaceId, userId],
      );
      if (count.count >= taskLimit) throw new RequestError(429, `You can have up to ${taskLimit} scheduled tasks.`);
      const { rows: [task] } = await client.query<{ id: string }>(
        `insert into personal_agent_tasks (workspace_id, user_id, creation_key, creation_hash, settings, next_run_at)
         values ($1, $2, $3, $4, $5, $6) returning id`, [workspaceId, userId, idempotencyKey, hash, JSON.stringify(input), nextRunAt ?? null],
      );
      return taskOf(await this.readTask(client, workspaceId, userId, task.id));
    });
  }

  async updateTask(userId: string, id: string, input: PersonalAgentTaskInput, nextRunAt: Date | undefined): Promise<PersonalAgentTask> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      await this.lockAgent(client, workspaceId, userId);
      const task = await this.readTask(client, workspaceId, userId, id, true);
      const paused = input.recurrence !== "manual" && task.paused;
      await client.query(
        `update personal_agent_tasks set settings = $4, next_run_at = $5, paused = $6 where workspace_id = $1 and user_id = $2 and id = $3`,
        [workspaceId, userId, id, JSON.stringify(input), paused ? null : nextRunAt ?? null, paused],
      );
      return taskOf(await this.readTask(client, workspaceId, userId, id));
    });
  }

  async setTaskPaused(userId: string, id: string, paused: boolean, nextRun?: NextTaskRun): Promise<PersonalAgentTask> {
    return this.transaction(async (client) => {
      const workspaceId = await this.memberWorkspace(client, userId);
      await this.lockAgent(client, workspaceId, userId);
      const task = await this.readTask(client, workspaceId, userId, id, true);
      if (task.settings.recurrence === "manual") throw new RequestError(409, "This workflow runs on demand.");
      if (task.paused === paused) return taskOf(task);
      const { rows: [{ now }] } = await client.query<{ now: Date }>("select clock_timestamp() as now");
      const nextRunAt = paused ? undefined : nextRun?.(task.settings, now);
      if (!paused && !nextRunAt) throw new RequestError(409, "Edit the task to choose a future run before resuming.");
      await client.query(
        "update personal_agent_tasks set paused = $4, next_run_at = $5 where workspace_id = $1 and user_id = $2 and id = $3",
        [workspaceId, userId, id, paused, nextRunAt ?? null],
      );
      if (paused) await this.cancelTaskRuns(client, workspaceId, userId, id, "This task was paused.", true);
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

  private async cancelTaskRuns(client: PoolClient, workspaceId: string, userId: string, id: string, error: string, scheduledOnly = false) {
    const { rows } = await client.query<{ id: string }>(
      `update personal_agent_runs set status = 'failed', error = $4, claim_id = null, claim_until = null, task_finished_at = clock_timestamp()
       where workspace_id = $1 and user_id = $2 and task_id = $3 and status in ('queued', 'running', 'waiting_approval')
         and (not $5::boolean or not manually_triggered)
       returning id`, [workspaceId, userId, id, error, scheduledOnly],
    );
    await this.closePersonalApprovals(client, rows.map(({ id }) => id));
  }

  async enqueueDueTasks(nextRun: NextTaskRun): Promise<number> {
    const { rows } = await this.pool.query<TaskCandidate>(
      `select task.id, task.workspace_id, task.user_id
       from personal_agent_tasks task join workspace_members member using (workspace_id, user_id)
       left join personal_agent_runs last_run on last_run.id = task.last_run_id
       where task.next_run_at <= statement_timestamp()
         and member.revoked_at is null and member.role in ('owner', 'admin', 'member')
         and (last_run.id is null or last_run.status not in ('queued', 'running', 'waiting_approval'))
         and (select count(*) from personal_agent_runs run where run.workspace_id = task.workspace_id and run.user_id = task.user_id
           and run.status in ('queued', 'running', 'waiting_approval')) < $1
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
        if (!task?.next_run_at || task.last_status === "queued" || task.last_status === "running" || task.last_status === "waiting_approval"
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
                and previous.status = 'succeeded' and not previous.manually_triggered and previous.question = $3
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
       ${recentScheduledActivity}`, [userId, historyLimit],
    );
    return rows.map(({ id, task_name, task_finished_at, answer, unread }) => {
      const preview = activityPreview(answer, 160);
      return { runId: id, name: task_name, ...(preview && { preview }), createdAt: task_finished_at.toISOString(), unread };
    });
  }

  async unreadTaskActivityRunIds(userId: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      `select id from (select run.id, run.task_activity_read_at ${recentScheduledActivity}) recent
       where task_activity_read_at is null`, [userId, historyLimit],
    );
    return rows.map(({ id }) => id);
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
    await this.pool.query(
      `with expired as (
         update personal_agent_runs run set status = 'failed', error = $1,
           task_finished_at = case when task_id is not null then clock_timestamp() end
         where run.status = 'waiting_approval' and exists (
           select 1 from agent_tool_approvals approval where approval.personal_run_id = run.id
             and approval.decision = 'pending' and approval.expires_at <= clock_timestamp())
         returning id
       )
       update agent_tool_approvals approval set decision = 'closed', action = null, checkpoint = null, draft_edits = null
       from expired where approval.personal_run_id = expired.id and approval.decision in ('pending', 'approved', 'declined')`,
      [expiredApproval],
    );
    type ClaimRow = Omit<PersonalAgentJob, "origin" | "taskChannelId" | "scheduled" | "scheduledSince" | "scheduledUntil" | "writingDraft">
      & Pick<RunRow, "origin" | "task_id" | "task_name" | "scheduled_for" | "manually_triggered" | "created_at" | "writing_draft_input">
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
         run.question, run.origin, run.task_id, run.task_name, run.task_channel_id, run.scheduled_for, run.scheduled_since, run.manually_triggered,
         run.created_at, run.writing_draft_input`,
    );
    if (!job) return;
    const scheduled = scheduleOf(job);
    return {
      id: job.id, workspaceId: job.workspaceId, userId: job.userId, lease: job.lease, question: job.question,
      ...(job.origin && { origin: job.origin }),
      ...(job.writing_draft_input && { writingDraft: job.writing_draft_input }),
      ...(scheduled && { scheduled, taskChannelId: job.task_channel_id ?? undefined,
        scheduledSince: job.scheduled_since?.toISOString(), scheduledUntil: job.created_at.toISOString() }),
    };
  }

  async mayRun(job: PersonalAgentJob): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `select 1 from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       where ${activePersonalAgentRun}`,
      [job.id, job.workspaceId, job.userId, job.lease],
    );
    return rowCount === 1;
  }

  async personalConnectorsForRun(job: PersonalAgentJob): Promise<PersonalConnectorRecord[]> {
    const { rows } = await this.pool.query<PersonalConnectorRecord>(
      `select ${connectorFields} from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       join personal_agent_connectors connector using (workspace_id, user_id)
       where ${activePersonalAgentRun} order by connector.position`,
      [job.id, job.workspaceId, job.userId, job.lease],
    );
    return rows;
  }

  async authorizePersonalConnector(job: PersonalAgentJob, { url, revision }: PersonalConnectorGrant): Promise<void> {
    const { rowCount } = await this.pool.query(
      `select 1 from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       join personal_agent_connectors connector using (workspace_id, user_id)
       where ${activePersonalAgentRun} and connector.url = $5 and connector.revision = $6`,
      [job.id, job.workspaceId, job.userId, job.lease, url, revision],
    );
    if (rowCount !== 1) throw connectorChanged();
  }

  private async listPersonalApprovals(client: PoolClient, workspaceId: string, userId: string, ids: string[]) {
    if (!ids.length) return new Map<string, AgentToolApproval>();
    const { rows } = await client.query<Pick<ApprovalRecord, "id" | "action" | "expires_at"> & { personal_run_id: string }>(
      `select approval.id, approval.action, approval.expires_at, approval.personal_run_id
       from agent_tool_approvals approval join personal_agent_connectors connector
         on connector.workspace_id = $1 and connector.user_id = $2 and connector.url = approval.action->>'serverUrl'
         and connector.revision = approval.connector_revision
       where approval.personal_run_id = any($3::uuid[]) and approval.decision = 'pending'
         and approval.expires_at > clock_timestamp()`, [workspaceId, userId, ids],
    );
    const result = new Map<string, AgentToolApproval>();
    for (const row of rows) {
      const summary = approvalSummary(row);
      if (summary) result.set(row.personal_run_id, summary);
    }
    return result;
  }

  private async latestPersonalApproval(database: Pool | PoolClient, runId: string) {
    const { rows: [approval] } = await database.query<ApprovalRecord & { unexpired: boolean }>(
      `select id, action, draft_edits, checkpoint, decision, expires_at, connector_revision, steering_version,
         expires_at > clock_timestamp() as unexpired
       from agent_tool_approvals where personal_run_id = $1 order by ordinal desc limit 1`, [runId],
    );
    return approval;
  }

  private async closePersonalApprovals(client: PoolClient, ids: string[]) {
    if (!ids.length) return;
    await client.query(
      `update agent_tool_approvals set decision = 'closed', action = null, checkpoint = null, draft_edits = null
       where personal_run_id = any($1::uuid[]) and decision in ('pending', 'approved', 'declined')`, [ids],
    );
  }

  private async hasStartedPersonalAction(client: PoolClient, runId: string): Promise<boolean> {
    const { rowCount } = await client.query(
      "select 1 from agent_tool_approvals where personal_run_id = $1 and decision = 'started' limit 1", [runId],
    );
    return rowCount === 1;
  }

  private async lockApprovalRun(client: PoolClient, job: PersonalAgentJob) {
    const { rowCount: member } = await client.query(
      `select 1 from workspace_members where workspace_id = $1 and user_id = $2
       and revoked_at is null and role in ('owner', 'admin', 'member') for share`, [job.workspaceId, job.userId],
    );
    if (!member || !await this.lockAgent(client, job.workspaceId, job.userId)) return false;
    const { rowCount: run } = await client.query(
      `select 1 from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       where ${activePersonalAgentRun} for update of run`, [job.id, job.workspaceId, job.userId, job.lease],
    );
    return run === 1;
  }

  private async personalApprovalGrantIsCurrent(client: PoolClient, workspaceId: string, userId: string, grant: PersonalConnectorGrant) {
    const { rowCount } = await client.query(
      `select 1 from personal_agent_connectors where workspace_id = $1 and user_id = $2 and url = $3 and revision = $4`,
      [workspaceId, userId, grant.url, grant.revision],
    );
    return rowCount === 1;
  }

  async pauseForApproval(job: PersonalAgentJob, { action, checkpoint, grant }: ApprovalCheckpoint & {
    grant: PersonalConnectorGrant;
  }): Promise<boolean> {
    return this.transaction(async (client) => {
      if (grant.url !== action.serverUrl || !await this.lockApprovalRun(client, job)
        || !await this.personalApprovalGrantIsCurrent(client, job.workspaceId, job.userId, grant)) return false;
      await this.closePersonalApprovals(client, [job.id]);
      await client.query(
        "insert into agent_tool_approvals (personal_run_id, action, checkpoint, connector_revision) values ($1, $2, $3, $4)",
        [job.id, action, checkpoint, grant.revision],
      );
      await client.query(
        "update personal_agent_runs set status = 'waiting_approval', claim_id = null, claim_until = null where id = $1", [job.id],
      );
      return true;
    });
  }

  async approvalForJob(job: PersonalAgentJob) {
    if (!await this.mayRun(job)) throw new RequestError(409, changedApproval);
    const row = await this.latestPersonalApproval(this.pool, job.id);
    if (!row || row.decision === "closed") return;
    if (row.decision === "started") throw new RequestError(409, uncertainAction);
    if (row.expires_at.getTime() <= Date.now()) throw new RequestError(409, expiredApproval);
    const checkpoint = decidedCheckpoint(row);
    if (!checkpoint) throw new RequestError(409, changedApproval);
    return checkpoint;
  }

  private async requirePendingPersonalApproval(client: PoolClient, userId: string, runId: string, approvalId: string) {
    const workspaceId = await this.memberWorkspace(client, userId);
    if (!await this.lockAgent(client, workspaceId, userId)) throw new RequestError(404, "Personal agent run not found.");
    const { rows: [run] } = await client.query<Pick<RunRow, "id" | "status">>(
      `select id, status from personal_agent_runs where workspace_id = $1 and user_id = $2 and id = $3 for update`,
      [workspaceId, userId, runId],
    );
    if (!run) throw new RequestError(404, "Personal agent run not found.");
    if (run.status !== "waiting_approval") throw new RequestError(409, changedApproval);
    const latest = await this.latestPersonalApproval(client, runId);
    if (latest?.id !== approvalId || !latest.action || latest.decision !== "pending" || !latest.connector_revision
      || !await this.personalApprovalGrantIsCurrent(client, workspaceId, userId,
        { url: latest.action.serverUrl, revision: latest.connector_revision })) {
      throw new RequestError(409, changedApproval);
    }
    if (!latest.unexpired) throw new RequestError(409, expiredApproval);
    return latest.action;
  }

  async personalApprovalDraft(userId: string, runId: string, approvalId: string) {
    return this.transaction(async (client) => {
      const action = await this.requirePendingPersonalApproval(client, userId, runId, approvalId);
      if (!action.draft) throw new RequestError(409, missingApprovalDraft);
      return action;
    });
  }

  async decideApproval(userId: string, runId: string, approvalId: string, decision: ApprovalDecision,
    edits?: AgentApprovalDraftEdits): Promise<PersonalAgentRun> {
    return this.transaction(async (client) => {
      const action = await this.requirePendingPersonalApproval(client, userId, runId, approvalId);
      if (!approvalDraftEditsAreValid(action, decision, edits)) throw new RequestError(422, invalidApprovalDraft);
      const { rowCount } = await client.query(
        `update agent_tool_approvals set decision = $2, draft_edits = $3
         where id = $1 and decision = 'pending' and expires_at > clock_timestamp()`,
        [approvalId, decision === "approve" ? "approved" : "declined", edits ?? null],
      );
      if (rowCount !== 1) throw new RequestError(409, expiredApproval);
      const { rows: [updated] } = await client.query<RunRow>(
        `update personal_agent_runs set status = 'queued' where id = $1 returning ${runFields}`, [runId],
      );
      return runOf(updated);
    });
  }

  async consumeApproval(job: PersonalAgentJob, approvalId: string, action: McpApprovalAction,
    grant: PersonalConnectorGrant): Promise<AgentApprovalDraftEdits | null> {
    return this.transaction(async (client) => {
      if (grant.url !== action.serverUrl || !await this.lockApprovalRun(client, job)
        || !await this.personalApprovalGrantIsCurrent(client, job.workspaceId, job.userId, grant)) return null;
      const latest = await this.latestPersonalApproval(client, job.id);
      if (latest?.id !== approvalId || latest.connector_revision !== grant.revision
        || !isDeepStrictEqual(latest.action, action)) return null;
      const { rowCount } = await client.query(
        `update agent_tool_approvals set decision = 'started', action = null, checkpoint = null, draft_edits = null
         where id = $1 and decision = 'approved' and expires_at > clock_timestamp()`, [approvalId],
      );
      return rowCount === 1 ? latest.draft_edits ?? {} : null;
    });
  }

  async previousExchanges(job: PersonalAgentJob): Promise<PreviousExchange[]> {
    const { rows } = await this.pool.query<PreviousExchange>(
      `select left(earlier.question, 2000) as question, left(earlier.answer, 2000) as answer,
              earlier.created_at, earlier.sources, earlier.exchange_context
       from personal_agent_runs run join workspace_members member using (workspace_id, user_id)
       join personal_agent_runs earlier using (workspace_id, user_id)
       where run.id = $1 and run.workspace_id = $2 and run.user_id = $3 and run.claim_id = $4
         and run.status = 'running' and run.claim_until > clock_timestamp()
         and member.revoked_at is null and member.role in ('owner', 'admin', 'member')
         and earlier.status = 'succeeded' and earlier.task_id is null
         and (run.origin is null and earlier.origin is null or (
           run.origin->>'surface' = 'chat' and earlier.origin->>'surface' = 'chat'
           and earlier.origin->>'kind' = run.origin->>'kind'
           and earlier.origin->>'channelId' = run.origin->>'channelId'
           and earlier.origin->>'threadId' = run.origin->>'threadId'
         ))
         and (earlier.created_at, earlier.id) < (run.created_at, run.id)
       order by earlier.created_at desc, earlier.id desc limit 4`,
      [job.id, job.workspaceId, job.userId, job.lease],
    );
    return rows.reverse();
  }

  async finish(job: PersonalAgentJob, output: RunOutput): Promise<boolean> {
    const grants = "answer" in output ? output.connectorGrants : undefined;
    return this.transaction(async (client) => {
      if (!await this.lockApprovalRun(client, job)) return false;
      let result = output;
      if (grants?.length) {
        const { rows } = await client.query<PersonalConnectorGrant>(
          "select url, revision from personal_agent_connectors where workspace_id = $1 and user_id = $2", [job.workspaceId, job.userId],
        );
        const revisions = new Map(rows.map(({ url, revision }) => [url, revision]));
        if (grants.some(({ url, revision }) => revisions.get(url) !== revision)) result = { error: connectorChangedMessage };
      }
      if ("error" in result && await this.hasStartedPersonalAction(client, job.id)) result = { error: uncertainAction };
      let revised: PersonalAgentWritingDraft | undefined;
      let created: PersonalAgentWritingDraft | undefined;
      const base = job.writingDraft;
      if ("answer" in result && result.writingDraft) {
        if (base && !result.writingDraftStartsNew) {
          const current = (await this.readWritingDraft(client, job.workspaceId, job.userId, base.id))?.writing_draft;
          if (current?.revision === base.revision) {
            revised = { ...result.writingDraft, id: base.id, revision: base.revision + 1 };
          } else {
            result = { answer: "The draft changed while I was working. Your latest edits are still there. Ask me to revise that version." };
          }
        } else {
          created = { ...result.writingDraft, id: job.id, revision: 1 };
        }
      }
      const saved = await this.persistRun(client, job, result, created);
      if (!saved) return false;
      if (revised) await this.replaceWritingDraft(client, job.workspaceId, job.userId, revised);
      await this.closePersonalApprovals(client, [job.id]);
      return saved;
    });
  }

  private async persistRun(database: PoolClient, job: PersonalAgentJob, output: RunOutput,
    writingDraft?: PersonalAgentWritingDraft): Promise<boolean> {
    const success = "answer" in output;
    const { rowCount } = await database.query(
      `with active_member as materialized (
         select workspace_id, user_id from workspace_members
         where workspace_id = $2 and user_id = $3 and revoked_at is null and role in ('owner', 'admin', 'member') for share
       )
       update personal_agent_runs run set status = $5, answer = $6, sources = $7, error = $8, writing_draft = $9,
         retryable = $10 and run.task_id is null, exchange_context = $11,
         claim_id = null, claim_until = null, task_finished_at = case when run.task_id is not null then clock_timestamp() end
       from active_member member
       where run.id = $1 and run.workspace_id = member.workspace_id and run.user_id = member.user_id
         and run.claim_id = $4 and run.status = 'running' and run.claim_until > clock_timestamp()`,
      [job.id, job.workspaceId, job.userId, job.lease, success ? "succeeded" : "failed",
        success ? output.answer : null, JSON.stringify(success ? output.sources ?? [] : []), success ? null : output.error,
        writingDraft ?? null, !success && Boolean(output.retryable), success ? output.exchangeContext ?? null : null],
    );
    return rowCount === 1;
  }
}
