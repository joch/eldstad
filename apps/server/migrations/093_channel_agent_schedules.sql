create table channel_agent_schedules (
    agent_id uuid not null references built_in_agent_settings (agent_id) on delete cascade,
    channel_id uuid not null,
    configured_by text not null references "user" (id) on delete cascade,
    recurrence text not null check (recurrence in ('daily', 'weekdays', 'weekly')),
    local_time text not null check (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
    time_zone text not null,
    weekday smallint check (weekday between 0 and 6),
    prompt text,
    paused boolean not null,
    next_run_at timestamptz,
    occurrence_id uuid not null,
    claim_id uuid,
    claim_until timestamptz,
    last_run_at timestamptz,
    last_error text,
    last_succeeded_for timestamptz,
    primary key (agent_id, channel_id),
    foreign key (channel_id, agent_id) references agent_channel_grants (channel_id, agent_id) on delete cascade,
    check ((recurrence = 'weekly') = (weekday is not null)),
    check (paused = (next_run_at is null)),
    check ((claim_id is null) = (claim_until is null)),
    check (not paused or claim_id is null)
);

create index channel_agent_schedules_due on channel_agent_schedules (next_run_at, agent_id, channel_id) where not paused;
