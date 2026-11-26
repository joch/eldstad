create table personal_agents (
    workspace_id uuid not null,
    user_id text not null,
    name text not null check (char_length(name) between 1 and 32),
    primary key (workspace_id, user_id),
    foreign key (workspace_id, user_id) references workspace_members (workspace_id, user_id) on delete cascade
);

create table personal_agent_runs (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null,
    user_id text not null,
    idempotency_key uuid not null,
    question text not null check (char_length(question) between 1 and 4000),
    origin jsonb check (jsonb_typeof(origin) = 'object'),
    status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
    answer text,
    sources jsonb not null default '[]' check (jsonb_typeof(sources) = 'array'),
    error text,
    created_at timestamptz not null default clock_timestamp(),
    claim_id uuid,
    claim_until timestamptz,
    foreign key (workspace_id, user_id) references personal_agents (workspace_id, user_id) on delete cascade,
    unique (workspace_id, user_id, idempotency_key),
    check ((status = 'running') = (claim_id is not null and claim_until is not null)),
    check ((claim_id is null) = (claim_until is null)),
    check ((status = 'succeeded') = (answer is not null)),
    check ((status = 'failed') = (error is not null)),
    check (status = 'succeeded' or sources = '[]')
);

create index personal_agent_history on personal_agent_runs (workspace_id, user_id, created_at desc, id desc);
create index personal_agent_queue on personal_agent_runs (created_at, id) where status in ('queued', 'running');
create unique index personal_agent_one_running on personal_agent_runs (workspace_id, user_id) where status = 'running';
