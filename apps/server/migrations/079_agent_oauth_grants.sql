create table agent_oauth_grants (
    id uuid primary key default gen_random_uuid(),
    agent_id uuid not null references agents (id) on delete cascade,
    client_id text not null check (length(client_id) between 1 and 2048),
    client_name text not null check (length(client_name) between 1 and 160),
    scopes text[] not null check (
        cardinality(scopes) > 0 and array_position(scopes, null) is null
        and scopes <@ array['mentions:read', 'channels:read', 'threads:reply', 'handoffs:send', 'handoffs:pick_up']
    ),
    created_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz
);

create index agent_oauth_grants_active on agent_oauth_grants (agent_id, created_at, id) where revoked_at is null;

create function notify_agent_oauth_grant_revocation() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('agentId', new.agent_id, 'access', true)::text);
    return null;
end;
$$;

create trigger agent_oauth_grant_access_wake after update of revoked_at on agent_oauth_grants
    for each row when (old.revoked_at is distinct from new.revoked_at)
    execute function notify_agent_oauth_grant_revocation();
