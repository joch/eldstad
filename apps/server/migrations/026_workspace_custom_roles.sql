create table workspace_custom_roles (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id) on delete cascade,
    name text not null check (btrim(name) = name and char_length(name) between 1 and 80),
    handle text not null check (
        char_length(handle) between 1 and 32
        and handle ~ '^[a-z][a-z0-9]*([-_][a-z0-9]+)*$'
        and handle not in ('owner', 'admin', 'administrator', 'member', 'user', 'everyone', 'here', 'channel', 'all')
    ),
    retired_at timestamptz,
    unique (workspace_id, id)
);
create unique index workspace_custom_roles_active_handle on workspace_custom_roles (workspace_id, handle) where retired_at is null;

create table workspace_custom_role_members (
    workspace_id uuid not null,
    role_id uuid not null,
    user_id text not null,
    primary key (workspace_id, role_id, user_id),
    foreign key (workspace_id, role_id) references workspace_custom_roles (workspace_id, id) on delete cascade,
    foreign key (workspace_id, user_id) references workspace_members (workspace_id, user_id) on delete cascade
);
create index workspace_custom_role_members_user on workspace_custom_role_members (workspace_id, user_id);
