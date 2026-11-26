create table personal_agent_tasks (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null,
    user_id text not null,
    creation_key uuid not null,
    creation_hash text not null,
    settings jsonb not null check (jsonb_typeof(settings) = 'object'),
    paused boolean not null default false,
    next_run_at timestamptz,
    last_run_id uuid,
    deleted_at timestamptz,
    foreign key (workspace_id, user_id) references personal_agents (workspace_id, user_id) on delete cascade,
    unique (workspace_id, user_id, creation_key),
    check (not paused or next_run_at is null),
    check (deleted_at is null or next_run_at is null)
);

create index personal_agent_tasks_owner on personal_agent_tasks (workspace_id, user_id) where deleted_at is null;
create index personal_agent_tasks_due on personal_agent_tasks (next_run_at, id) where next_run_at is not null;

alter table personal_agent_runs
    add column task_id uuid,
    add column task_name text,
    add column task_channel_id uuid,
    add column task_notify boolean not null default false,
    add column scheduled_for timestamptz,
    add column scheduled_since timestamptz,
    add column task_finished_at timestamptz,
    add column task_activity_read_at timestamptz,
    add check ((task_id is null) = (task_name is null)),
    add check ((task_id is null) = (scheduled_for is null)),
    add check (task_id is not null or (task_channel_id is null and not task_notify and scheduled_since is null)),
    add check (task_id is null or origin is null),
    add check ((task_finished_at is null) = (task_id is null or status in ('queued', 'running')));

create unique index personal_agent_task_occurrence on personal_agent_runs (workspace_id, user_id, task_id, scheduled_for)
    where task_id is not null;
create index personal_agent_owner_pending on personal_agent_runs (workspace_id, user_id, created_at, id)
    where status in ('queued', 'running');
create index personal_agent_task_activity on personal_agent_runs (workspace_id, user_id, task_finished_at desc, id desc)
    where task_notify and status = 'succeeded';
