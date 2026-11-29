alter table workspaces add column community_mode boolean not null default false;

create table community_post_limits (
    workspace_id uuid not null,
    user_id text not null,
    credit double precision not null check (credit >= 0 and credit <= 8),
    updated_at timestamptz not null,
    primary key (workspace_id, user_id),
    foreign key (workspace_id, user_id) references workspace_members(workspace_id, user_id) on delete cascade
);
