create table workspace_members (
    workspace_id uuid not null references workspaces (id) on delete cascade,
    user_id text not null references "user" (id) on delete cascade,
    role text not null check (role in ('owner', 'member')),
    joined_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz,
    primary key (workspace_id, user_id)
);
create index workspace_member_active_user on workspace_members (user_id) where revoked_at is null;

insert into workspace_members (workspace_id, user_id, role, joined_at)
select channel.workspace_id, member.user_id,
    case when bool_or(member.role = 'owner') then 'owner' else 'member' end,
    person."createdAt"
from channel_members as member
join channels as channel on channel.id = member.channel_id
join "user" as person on person.id = member.user_id
group by channel.workspace_id, member.user_id, person."createdAt";

alter table channels add unique (workspace_id, id);
alter table workspaces
    add column default_channel_id uuid,
    add foreign key (id, default_channel_id) references channels (workspace_id, id)
        on delete set null (default_channel_id);

update workspaces as workspace
set default_channel_id = (
    select channel.id from channels as channel
    where channel.workspace_id = workspace.id
    order by (channel.name = 'releases') desc, channel.id
    limit 1
);

create table workspace_invites (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id) on delete cascade,
    email text not null check (email = lower(email)),
    secret_digest text unique check (secret_digest ~ '^[a-f0-9]{64}$'),
    created_by text not null references "user" (id),
    created_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null default (clock_timestamp() + interval '48 hours'),
    accepted_at timestamptz,
    accepted_by text references "user" (id),
    cancelled_at timestamptz,
    check ((accepted_at is not null) = (accepted_by is not null)),
    check (num_nonnulls(secret_digest, accepted_at, cancelled_at) = 1)
);
create index workspace_open_invites on workspace_invites (workspace_id, email) where secret_digest is not null;
