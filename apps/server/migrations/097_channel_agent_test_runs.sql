alter table channel_agent_schedules
    add column config_revision uuid not null default gen_random_uuid();

alter table channel_agent_schedule_runs
    drop constraint channel_agent_schedule_runs_status_check,
    drop constraint channel_agent_schedule_runs_check,
    alter column lease_until drop not null,
    add column trigger text not null default 'schedule' check (trigger in ('schedule', 'test')),
    add column requester_id text references "user" (id) on delete cascade,
    add column agent_revision uuid,
    add column schedule_revision uuid,
    add column anchor_at timestamptz,
    add column preview_body text check (length(preview_body) between 1 and 8000),
    add column published_at timestamptz,
    add check (status in ('queued', 'running', 'succeeded', 'failed', 'interrupted')),
    add check ((status in ('queued', 'running')) = (finished_at is null)),
    add check (status <> 'queued' or (trigger = 'test' and lease_until is null)),
    add check (status <> 'running' or lease_until is not null),
    add check (trigger = 'test' or num_nonnulls(requester_id, agent_revision, schedule_revision, anchor_at, preview_body, published_at) = 0),
    add check (trigger = 'schedule' or num_nonnulls(requester_id, agent_revision, schedule_revision) = 3),
    add check (preview_body is null or (status = 'succeeded' and published_at is null)),
    add check (published_at is null or status = 'succeeded');

create index channel_agent_test_runs_queue on channel_agent_schedule_runs (started_at, id)
    where trigger = 'test' and status = 'queued';

create unique index channel_agent_test_runs_active_requester on channel_agent_schedule_runs (agent_id, channel_id, requester_id)
    where trigger = 'test' and status in ('queued', 'running');
