alter table channel_members add column role text not null default 'member'
    check (role in ('owner', 'member'));

-- Give the development owner access on databases created by the first demo.
update channel_members as membership
set role = 'owner'
from channels as channel
join workspaces as workspace on workspace.id = channel.workspace_id
join "user" as person on person.email = 'johnny@example.test'
where workspace.demo and channel.name = 'releases'
  and membership.channel_id = channel.id and membership.user_id = person.id;

create table channel_webhooks (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels (id) on delete cascade,
    name text not null check (length(name) between 1 and 80),
    secret_digest text not null check (secret_digest ~ '^[a-f0-9]{64}$'),
    created_at timestamptz not null default now(),
    rotated_at timestamptz,
    unique (channel_id, id)
);

alter table messages alter column author_id drop not null;
alter table messages
    add column webhook_id uuid,
    add column slack_content jsonb,
    add column webhook_delivery_key text,
    add foreign key (channel_id, webhook_id) references channel_webhooks (channel_id, id),
    add unique (webhook_id, webhook_delivery_key),
    add check (
        (author_id is not null and webhook_id is null and slack_content is null and webhook_delivery_key is null)
        or (author_id is null and webhook_id is not null and slack_content is not null)
    );
