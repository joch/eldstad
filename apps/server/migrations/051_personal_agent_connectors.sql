create table personal_agent_connectors (
    workspace_id uuid not null,
    user_id text not null,
    url text not null,
    position integer not null check (position >= 0),
    tools text[] not null check (cardinality(tools) between 1 and 12),
    token text,
    oauth_state text,
    oauth_needs_reconnect boolean not null default false,
    revision uuid not null default gen_random_uuid(),
    primary key (workspace_id, user_id, url),
    unique (workspace_id, user_id, position),
    foreign key (workspace_id, user_id) references personal_agents (workspace_id, user_id) on delete cascade,
    check (token is null or oauth_state is null),
    check (not oauth_needs_reconnect or oauth_state is not null)
);

create table personal_agent_oauth_flows (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null,
    user_id text not null,
    state_digest text not null unique,
    url text not null,
    status text not null check (status in ('pending', 'exchanging', 'connected', 'failed')),
    secret text,
    expires_at timestamptz not null,
    foreign key (workspace_id, user_id) references personal_agents (workspace_id, user_id) on delete cascade,
    check ((status = 'failed') = (secret is null))
);

create index personal_agent_oauth_flows_expiry on personal_agent_oauth_flows (expires_at);
