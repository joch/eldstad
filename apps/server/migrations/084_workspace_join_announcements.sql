alter table workspaces
    add column join_announcement_channel_id uuid,
    add foreign key (id, join_announcement_channel_id) references channels (workspace_id, id)
        on delete set null (join_announcement_channel_id);

alter table messages
    drop constraint messages_one_author_check,
    add column system_kind text check (system_kind in ('workspace_join')),
    add column workspace_join_user_id text references "user" (id),
    add constraint messages_join_member_check check ((system_kind is not null) = (workspace_join_user_id is not null)),
    add constraint messages_one_author_check
        check (num_nonnulls(author_id, webhook_id, agent_id, channel_share_id, system_kind) = 1);

alter table message_reactions
    drop constraint message_reactions_pkey,
    alter column user_id drop not null,
    add column agent_id uuid references agents (id) on delete cascade,
    add constraint message_reactions_one_actor_check check (num_nonnulls(user_id, agent_id) = 1),
    add unique (channel_id, message_id, emoji, user_id);

create unique index message_reactions_agent on message_reactions (agent_id, channel_id, message_id, emoji)
    where agent_id is not null;
