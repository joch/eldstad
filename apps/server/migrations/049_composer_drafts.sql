create table composer_drafts (
    user_id text not null references "user" (id) on delete cascade,
    scope text not null,
    local_channel_id uuid references channels (id) on delete cascade,
    shared_channel_id uuid references joined_channels (id) on delete cascade,
    thread_id uuid,
    revision integer not null check (revision > 0),
    content jsonb,
    updated_at timestamptz not null default clock_timestamp(),
    primary key (user_id, scope),
    foreign key (local_channel_id, thread_id) references messages (channel_id, id) on delete cascade,
    check (num_nonnulls(local_channel_id, shared_channel_id) = 1)
);

create index composer_drafts_local on composer_drafts (local_channel_id, thread_id) where local_channel_id is not null;
create index composer_drafts_shared on composer_drafts (shared_channel_id) where shared_channel_id is not null;
