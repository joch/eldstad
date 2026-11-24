create table thread_follows (
    channel_id uuid not null,
    user_id text not null,
    thread_id uuid not null,
    following boolean not null,
    primary key (channel_id, user_id, thread_id),
    foreign key (channel_id, user_id) references channel_members (channel_id, user_id) on delete cascade,
    foreign key (channel_id, thread_id) references messages (channel_id, id) on delete cascade
);

create index thread_participants on messages (channel_id, thread_id, author_id)
    where thread_id is not null and author_id is not null;

alter table channel_events
    drop constraint channel_events_kind_check,
    drop constraint channel_events_check,
    add check (kind in ('message.created', 'read.updated', 'handoff.updated', 'share.updated', 'follow.updated')),
    add constraint channel_events_viewer_check check ((kind in ('read.updated', 'follow.updated')) = (viewer_id is not null));
