create table channel_groups (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id) on delete cascade,
    creator_id text not null,
    name text not null check (length(name) between 1 and 60),
    unique (workspace_id, id),
    foreign key (workspace_id, creator_id) references workspace_members (workspace_id, user_id)
);
create unique index channel_group_name on channel_groups (workspace_id, lower(name));

alter table channels
    add column group_id uuid,
    add foreign key (workspace_id, group_id) references channel_groups (workspace_id, id)
        on delete set null (group_id),
    add check (group_id is null or (direct_user_low is null and direct_group_ids is null));
create index channels_by_group on channels (group_id) where group_id is not null;

alter table joined_channels
    add column group_id uuid,
    add foreign key (workspace_id, group_id) references channel_groups (workspace_id, id)
        on delete set null (group_id);
create index joined_channels_by_group on joined_channels (group_id) where group_id is not null;
