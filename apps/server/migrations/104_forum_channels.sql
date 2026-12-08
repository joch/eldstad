alter table channels add column kind text not null default 'chat'
    check (kind in ('chat', 'forum'));
alter table channels add constraint forum_requires_room
    check (kind <> 'forum' or (direct_user_low is null and direct_group_ids is null));

alter table messages add column forum_title text;
alter table messages add constraint forum_title_requires_root
    check (forum_title is null or (thread_id is null and length(forum_title) between 1 and 120));

create index forum_post_roots on messages (channel_id, sequence desc)
    where forum_title is not null and deleted_at is null;
