create table channel_agent_workflows (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels(id) on delete cascade,
    agent_id uuid not null references built_in_agent_settings(agent_id) on delete cascade,
    position integer generated always as identity,
    label text not null check (char_length(label) between 1 and 44),
    placement text not null check (placement in ('header', 'menu')),
    audience text not null check (audience in ('members', 'managers')),
    enabled boolean not null,
    prompt text not null check (char_length(prompt) between 1 and 4000),
    fields jsonb not null check (jsonb_typeof(fields) = 'array'),
    unique (channel_id, id)
);

create index channel_agent_workflows_channel_order_idx on channel_agent_workflows(channel_id, position);

create table channel_agent_workflow_starts (
    channel_id uuid not null,
    workflow_id uuid not null,
    requester_id text not null references "user"(id) on delete cascade,
    idempotency_key uuid not null,
    values_digest text not null,
    run_id uuid not null unique references built_in_agent_runs(id) on delete cascade,
    foreign key (channel_id, workflow_id) references channel_agent_workflows(channel_id, id) on delete cascade,
    primary key (channel_id, workflow_id, requester_id, idempotency_key)
);
