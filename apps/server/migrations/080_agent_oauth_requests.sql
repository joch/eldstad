create table agent_oauth_requests (
    id uuid primary key default gen_random_uuid(),
    signed_query text not null,
    consent_ready boolean not null,
    expires_at timestamptz not null default (clock_timestamp() + interval '10 minutes'),
    used_at timestamptz
);

create index agent_oauth_request_expiration on agent_oauth_requests (expires_at);
