alter table built_in_agent_connectors
    add column oauth_state text,
    add column oauth_needs_reconnect boolean not null default false,
    add check (token is null or oauth_state is null),
    add check (not oauth_needs_reconnect or oauth_state is not null);

create table built_in_agent_oauth_flows (
    id uuid primary key default gen_random_uuid(),
    state_digest text not null unique,
    user_id text not null references "user" (id) on delete cascade,
    channel_id uuid not null references channels (id) on delete cascade,
    agent_id uuid references built_in_agent_settings (agent_id) on delete cascade,
    url text not null,
    status text not null check (status in ('pending', 'exchanging', 'connected', 'failed')),
    secret text,
    expires_at timestamptz not null,
    check ((status = 'failed') = (secret is null))
);

create index built_in_agent_oauth_flows_expiry on built_in_agent_oauth_flows (expires_at);
