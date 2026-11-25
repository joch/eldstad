create table channel_guest_invites (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels (id) on delete cascade,
    email text not null check (email = lower(email)),
    secret_digest text unique,
    created_by text not null references "user" (id),
    expires_at timestamptz not null default (clock_timestamp() + interval '7 days'),
    verification_digest text unique,
    verification_issued_at timestamptz,
    verification_expires_at timestamptz,
    accepted_by text references "user" (id),
    revoked_at timestamptz
);

create index channel_guest_invites_by_channel on channel_guest_invites (channel_id, email);

create table guest_channel_access (
    user_id text primary key references "user" (id) on delete cascade,
    channel_id uuid not null references channels (id) on delete cascade,
    joined_at timestamptz not null default clock_timestamp(),
    joined_sequence bigint not null,
    read_through bigint not null check (read_through >= joined_sequence),
    revoked_at timestamptz
);

create index guest_channel_access_by_channel on guest_channel_access (channel_id) where revoked_at is null;

alter table messages add column is_guest boolean not null default false;
