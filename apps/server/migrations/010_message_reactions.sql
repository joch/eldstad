create table message_reactions (
    channel_id uuid not null,
    message_id uuid not null,
    user_id text not null references "user" (id) on delete cascade,
    emoji text not null check (emoji in ('👍', '👀', '✅')),
    primary key (channel_id, message_id, emoji, user_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade
);

alter table channel_events
    drop constraint channel_events_kind_check,
    add check (kind in ('message.created', 'read.updated', 'handoff.updated', 'share.updated', 'follow.updated', 'reaction.updated'));
