-- Better Auth core schema. The quoted names mirror its built-in PostgreSQL adapter.
create table "user" (
    id text primary key,
    name text not null,
    email text not null unique,
    "emailVerified" boolean not null default false,
    image text,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now()
);

create table "session" (
    id text primary key,
    "userId" text not null references "user" (id) on delete cascade,
    token text not null unique,
    "expiresAt" timestamptz not null,
    "ipAddress" text,
    "userAgent" text,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now()
);
create index sessions_by_user_id on "session" ("userId");

create table account (
    id text primary key,
    "userId" text not null references "user" (id) on delete cascade,
    "accountId" text not null,
    "providerId" text not null,
    "accessToken" text,
    "refreshToken" text,
    "accessTokenExpiresAt" timestamptz,
    "refreshTokenExpiresAt" timestamptz,
    scope text,
    "idToken" text,
    password text,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now(),
    unique ("providerId", "accountId")
);
create index account_user on account ("userId");

create table verification (
    id text primary key,
    identifier text not null,
    value text not null,
    "expiresAt" timestamptz not null,
    "createdAt" timestamptz not null default now(),
    "updatedAt" timestamptz not null default now()
);
create index verification_identifier on verification (identifier);

create table installation (
    id uuid primary key default gen_random_uuid(),
    singleton boolean not null unique default true check (singleton)
);
insert into installation default values;

create table workspaces (
    id uuid primary key default gen_random_uuid(),
    installation_id uuid not null references installation (id),
    slug text not null,
    name text not null,
    demo boolean not null default false,
    unique (installation_id, slug)
);

create table channels (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id),
    name text not null,
    description text not null default '',
    event_sequence bigint not null default 0 check (event_sequence >= 0),
    unique (workspace_id, name)
);

create table channel_members (
    channel_id uuid not null references channels (id) on delete cascade,
    user_id text not null references "user" (id) on delete cascade,
    primary key (channel_id, user_id)
);
create index channel_member_user on channel_members (user_id, channel_id);

create table messages (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels (id) on delete cascade,
    author_id text not null references "user" (id),
    body text not null check (length(body) between 1 and 8000),
    created_at timestamptz not null default clock_timestamp(),
    sequence bigint not null check (sequence > 0),
    thread_id uuid,
    idempotency_key uuid not null,
    unique (channel_id, id),
    unique (channel_id, sequence),
    unique (channel_id, author_id, idempotency_key),
    foreign key (channel_id, thread_id) references messages (channel_id, id)
);
create index message_thread on messages (channel_id, thread_id, sequence);

create table read_positions (
    channel_id uuid not null,
    user_id text not null,
    topic_id uuid not null,
    through_sequence bigint not null check (through_sequence > 0),
    primary key (channel_id, user_id, topic_id),
    foreign key (channel_id, user_id) references channel_members (channel_id, user_id) on delete cascade
);

create table channel_events (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels (id) on delete cascade,
    sequence bigint not null check (sequence > 0),
    kind text not null check (kind in ('message.created', 'read.updated')),
    subject_id uuid not null,
    viewer_id text,
    version integer not null default 1,
    created_at timestamptz not null default clock_timestamp(),
    unique (channel_id, sequence),
    check ((kind = 'read.updated') = (viewer_id is not null))
);
