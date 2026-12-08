alter table messages add column forum_closed boolean not null default false;
alter table messages add column original_forum_tag_ids uuid[] not null default '{}';
alter table messages add constraint forum_state_requires_root
    check ((not forum_closed and cardinality(original_forum_tag_ids) = 0)
        or (thread_id is null and (forum_title is not null or deleted_at is not null)));

create table forum_tags (
    channel_id uuid not null references channels (id) on delete cascade,
    id uuid not null default gen_random_uuid(),
    name text not null check (length(name) between 1 and 30),
    primary key (channel_id, id)
);
create unique index forum_tag_name on forum_tags (channel_id, lower(name));

create table message_forum_tags (
    channel_id uuid not null,
    message_id uuid not null,
    tag_id uuid not null,
    primary key (channel_id, message_id, tag_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade,
    foreign key (channel_id, tag_id) references forum_tags (channel_id, id) on delete cascade
);
create index forum_posts_by_tag on message_forum_tags (channel_id, tag_id, message_id);
