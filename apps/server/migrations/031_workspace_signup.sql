alter table workspaces add column signup_mode text not null default 'invite'
    check (signup_mode in ('invite', 'open'));

create table workspace_invite_links (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id) on delete cascade,
    secret_digest text unique check (secret_digest ~ '^[a-f0-9]{64}$'),
    created_by text not null references "user" (id),
    created_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null,
    max_joins integer not null check (max_joins between 1 and 10000),
    join_count integer not null default 0 check (join_count between 0 and max_joins),
    revoked_at timestamptz,
    check ((secret_digest is null) = (revoked_at is not null)),
    unique (workspace_id, id)
);
create index workspace_invite_links_by_workspace on workspace_invite_links (workspace_id, created_at desc);

create table workspace_signup_verifications (
    workspace_id uuid not null references workspaces (id) on delete cascade,
    email text not null check (email = lower(email)),
    invite_link_id uuid,
    secret_digest text unique check (secret_digest ~ '^[a-f0-9]{64}$'),
    issued_at timestamptz not null,
    expires_at timestamptz not null,
    primary key (workspace_id, email),
    foreign key (workspace_id, invite_link_id) references workspace_invite_links (workspace_id, id) on delete cascade
);
create index workspace_signup_verifications_by_issue on workspace_signup_verifications (workspace_id, issued_at);
