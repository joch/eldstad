create table channel_agent_schedule_runs (
    id uuid primary key,
    agent_id uuid not null,
    channel_id uuid not null,
    scheduled_for timestamptz not null,
    started_at timestamptz not null default clock_timestamp(),
    lease_until timestamptz not null,
    finished_at timestamptz,
    status text not null default 'running' check (status in ('running', 'succeeded', 'failed', 'interrupted')),
    provider text not null check (provider in ('openai', 'opper')),
    model text not null,
    turns integer not null default 0 check (turns >= 0),
    max_turns integer not null check (max_turns > 0),
    timeout_ms integer not null check (timeout_ms > 0),
    event_count integer not null default 0 check (event_count between 0 and 200),
    error_code text check (error_code in ('turn_limit', 'run_timeout', 'model_timeout', 'rate_limited',
        'provider_credentials', 'provider_unavailable', 'connector_unavailable', 'access_revoked', 'publication_failed',
        'interrupted', 'unexpected')),
    error_message text check (length(error_message) between 1 and 500),
    message_id uuid,
    foreign key (channel_id, agent_id) references agent_channel_grants (channel_id, agent_id) on delete cascade,
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete set null (message_id),
    check ((status = 'running') = (finished_at is null)),
    check ((status in ('failed', 'interrupted')) = (error_code is not null)),
    check ((error_code is null) = (error_message is null)),
    check (status = 'succeeded' or message_id is null)
);

create index channel_agent_schedule_runs_history on channel_agent_schedule_runs (agent_id, channel_id, started_at desc, id desc);
create index channel_agent_schedule_runs_retention on channel_agent_schedule_runs (started_at);
create index channel_agent_schedule_runs_expired on channel_agent_schedule_runs (lease_until) where status = 'running';

create table channel_agent_schedule_run_events (
    run_id uuid not null references channel_agent_schedule_runs (id) on delete cascade,
    id integer not null check (id between 1 and 200),
    at timestamptz not null default clock_timestamp(),
    type text not null check (type in ('model_started', 'model_finished', 'tool_started', 'tool_finished')),
    turn integer check (turn > 0),
    tool text check (length(tool) between 1 and 120),
    duration_ms integer check (duration_ms >= 0),
    outcome text check (outcome in ('succeeded', 'failed', 'blocked')),
    primary key (run_id, id)
);
