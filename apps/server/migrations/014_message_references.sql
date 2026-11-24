alter table messages
    add column original_reference_digest text check (original_reference_digest ~ '^[0-9a-f]{64}$');

create table message_references (
    channel_id uuid not null,
    message_id uuid not null,
    start_offset integer not null check (start_offset >= 0),
    end_offset integer not null check (end_offset > start_offset),
    user_id text references "user" (id),
    -- The send path holds the source channel lock. A link should not lock another channel.
    target_channel_id uuid,
    primary key (channel_id, message_id, start_offset),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade,
    check ((user_id is null) <> (target_channel_id is null))
);

create index message_mentions_by_recipient on message_references (user_id, channel_id, message_id)
    where user_id is not null;
