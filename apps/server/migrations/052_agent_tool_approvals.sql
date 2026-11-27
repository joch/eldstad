alter table built_in_agent_runs
    drop constraint built_in_agent_runs_status_check,
    add constraint built_in_agent_runs_status_check
        check (status in ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled'));

alter table personal_agent_runs
    drop constraint personal_agent_runs_status_check,
    add constraint personal_agent_runs_status_check
        check (status in ('queued', 'running', 'waiting_approval', 'succeeded', 'failed'));

-- The original scheduled completion constraint was unnamed.
do $$
declare
    old_check text;
begin
    select conname into strict old_check from pg_constraint
      where conrelid = 'personal_agent_runs'::regclass and contype = 'c'
        and pg_get_constraintdef(oid) like '%task_finished_at%';
    execute format('alter table personal_agent_runs drop constraint %I', old_check);
end $$;

alter table personal_agent_runs
    add constraint personal_agent_runs_task_completion_check
        check ((task_finished_at is null) = (task_id is null or status in ('queued', 'running', 'waiting_approval')));

alter table personal_agent_connectors
    drop constraint personal_agent_connectors_tools_check,
    add constraint personal_agent_connectors_tools_check check (cardinality(tools) between 0 and 12);

drop index personal_agent_owner_pending;
create index personal_agent_owner_pending on personal_agent_runs (workspace_id, user_id, created_at, id)
    where status in ('queued', 'running', 'waiting_approval');

create index personal_agent_waiting_for_approval on personal_agent_runs (id) where status = 'waiting_approval';
create index channel_agent_waiting_for_approval on built_in_agent_runs (id) where status = 'waiting_approval';

create table agent_tool_approvals (
    id uuid primary key default gen_random_uuid(),
    ordinal bigint generated always as identity,
    built_in_run_id uuid references built_in_agent_runs (id) on delete cascade,
    personal_run_id uuid references personal_agent_runs (id) on delete cascade,
    action jsonb,
    checkpoint text,
    decision text not null default 'pending' check (decision in ('pending', 'approved', 'declined', 'started', 'closed')),
    steering_version integer,
    connector_revision uuid,
    expires_at timestamptz not null default (clock_timestamp() + interval '15 minutes'),
    check (num_nonnulls(built_in_run_id, personal_run_id) = 1),
    check ((built_in_run_id is not null) = (steering_version is not null)),
    check ((personal_run_id is not null) = (connector_revision is not null)),
    check ((decision in ('started', 'closed')) = (action is null and checkpoint is null)),
    check ((action is null) = (checkpoint is null)),
    check (action is null or jsonb_typeof(action) = 'object')
);

create index agent_tool_approvals_channel_run on agent_tool_approvals (built_in_run_id, ordinal desc)
    where built_in_run_id is not null;
create index agent_tool_approvals_personal_run on agent_tool_approvals (personal_run_id, ordinal desc)
    where personal_run_id is not null;
