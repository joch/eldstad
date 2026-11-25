alter table agents
    add column built_in boolean not null default false,
    add check (not built_in or secret_digest is null);

alter table message_references
    drop constraint message_references_one_target,
    add column agent_id uuid references agents (id),
    add constraint message_references_one_target check (num_nonnulls(user_id, target_channel_id, role_id, agent_id) = 1);

create table built_in_agent_settings (
    workspace_id uuid primary key references workspaces (id) on delete cascade,
    agent_id uuid unique not null,
    channel_id uuid not null,
    revision uuid not null,
    enabled boolean not null,
    instructions text not null,
    provider_kind text not null check (provider_kind in ('openai', 'opper')),
    provider_model text not null,
    provider_url text not null,
    provider_key text not null,
    web boolean not null,
    connector_url text,
    connector_tools text[] not null default '{}',
    connector_token text,
    foreign key (channel_id, agent_id) references agent_channel_grants (channel_id, agent_id) on delete cascade,
    check (connector_url is not null or (cardinality(connector_tools) = 0 and connector_token is null))
);

create table built_in_agent_runs (
    id uuid primary key default gen_random_uuid(),
    agent_id uuid not null,
    channel_id uuid not null,
    thread_id uuid not null,
    trigger_message_id uuid not null,
    requester_id text not null references "user" (id),
    revision uuid not null,
    status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
    error text,
    retryable boolean not null default false,
    reply_message_id uuid,
    created_at timestamptz not null default clock_timestamp(),
    claim_id uuid,
    claim_until timestamptz,
    unique (trigger_message_id, agent_id),
    foreign key (channel_id, agent_id) references agent_channel_grants (channel_id, agent_id) on delete cascade,
    foreign key (channel_id, thread_id) references messages (channel_id, id) on delete cascade,
    foreign key (channel_id, trigger_message_id) references messages (channel_id, id) on delete cascade,
    foreign key (channel_id, reply_message_id) references messages (channel_id, id),
    check ((status = 'running') = (claim_id is not null and claim_until is not null)),
    check (not retryable or status = 'failed'),
    check ((status = 'succeeded') = (reply_message_id is not null))
);

create index built_in_agent_queue on built_in_agent_runs (created_at) where status in ('queued', 'running');
create index built_in_agent_thread on built_in_agent_runs (channel_id, thread_id, created_at desc);
