create table channel_support_workflows (
    channel_id uuid primary key references channels(id) on delete cascade,
    agent_id uuid not null references built_in_agent_settings(agent_id) on delete cascade,
    label text not null check (char_length(label) between 1 and 44),
    placement text not null check (placement in ('header', 'menu')),
    audience text not null check (audience in ('members', 'managers')),
    ask_impact boolean not null,
    enabled boolean not null
);

create table channel_support_cases (
    channel_id uuid not null references channels(id) on delete cascade,
    thread_id uuid primary key,
    number integer generated always as identity unique,
    requester_id text not null references "user"(id) on delete cascade,
    assignee_id text references "user"(id) on delete set null,
    idempotency_key uuid not null,
    subject text not null check (char_length(subject) between 1 and 100),
    description text not null check (char_length(description) between 1 and 2000),
    impact text check (impact in ('individual', 'team', 'service')),
    status text not null check (status in ('open', 'in_progress', 'resolved')),
    created_at timestamptz not null default clock_timestamp(),
    foreign key (channel_id, thread_id) references messages(channel_id, id) on delete cascade,
    unique (channel_id, requester_id, idempotency_key)
);

create index channel_support_cases_recent_idx on channel_support_cases(channel_id, number desc);
