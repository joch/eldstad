alter table channel_members add column push_mode text not null default 'default'
    check (push_mode in ('default', 'all', 'mentions', 'muted'));

create index channel_members_all_push on channel_members (channel_id, user_id) where push_mode = 'all';

alter table mention_push_jobs add column channel_message_eligible boolean not null default false;
