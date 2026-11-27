create table saved_messages (
    user_id text not null references "user" (id) on delete cascade,
    channel_id uuid not null,
    message_id uuid not null,
    saved_at timestamptz not null default clock_timestamp(),
    primary key (user_id, channel_id, message_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade
);

create index saved_messages_message on saved_messages (channel_id, message_id);
