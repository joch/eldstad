create table joined_channels (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id) on delete cascade,
    owner_id text not null references "user" (id),
    home_origin text not null,
    home_channel_id uuid not null,
    invite_digest text not null,
    name text not null,
    description text not null,
    home_workspace_name text not null,
    revoked_at timestamptz,
    unique (workspace_id, home_origin, invite_digest)
);

create table shared_channel_outbox (
    id bigint generated always as identity primary key,
    joined_channel_id uuid not null references joined_channels (id) on delete cascade,
    author_id text not null references "user" (id),
    author_name text not null,
    idempotency_key uuid not null,
    body text not null,
    thread_id uuid,
    status text not null default 'pending' check (status in ('pending', 'sent', 'rejected')),
    error text,
    next_attempt_at timestamptz not null default now(),
    unique (joined_channel_id, author_id, idempotency_key)
);

create index shared_channel_outbox_pending on shared_channel_outbox (joined_channel_id, id) where status = 'pending';
