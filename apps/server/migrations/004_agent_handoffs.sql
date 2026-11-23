create table agents (
    id uuid primary key default gen_random_uuid(),
    owner_id text not null references "user" (id),
    name text not null check (length(name) between 1 and 80),
    secret_digest text unique check (secret_digest ~ '^[a-f0-9]{64}$'),
    scopes text[] not null default array['threads:read', 'threads:reply', 'handoffs:send', 'handoffs:pick_up'],
    created_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz,
    check ((revoked_at is null) = (secret_digest is not null))
);
create index agent_owner on agents (owner_id, id);

create table agent_channel_grants (
    channel_id uuid not null references channels (id) on delete cascade,
    agent_id uuid not null unique references agents (id),
    primary key (channel_id, agent_id)
);

alter table messages
    drop constraint messages_check,
    add column agent_id uuid,
    add column is_handoff boolean not null default false,
    add foreign key (channel_id, agent_id) references agent_channel_grants (channel_id, agent_id),
    add check (num_nonnulls(author_id, webhook_id, agent_id) = 1),
    add check ((webhook_id is not null) = (slack_content is not null)),
    add check (webhook_delivery_key is null or webhook_id is not null),
    add check (not is_handoff or (agent_id is not null and thread_id is not null));
create unique index agent_reply_idempotency on messages (agent_id, idempotency_key)
    where agent_id is not null and not is_handoff;

create table agent_handoffs (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null,
    message_id uuid not null unique,
    thread_id uuid not null,
    source_agent_id uuid not null,
    recipient_id text not null references "user" (id),
    summary text not null,
    request text not null,
    refs text[] not null,
    idempotency_key uuid not null,
    picked_up_agent_id uuid,
    picked_up_at timestamptz,
    reply_message_id uuid unique,
    unique (source_agent_id, idempotency_key),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade,
    foreign key (channel_id, thread_id) references messages (channel_id, id) on delete cascade,
    foreign key (channel_id, source_agent_id) references agent_channel_grants (channel_id, agent_id),
    foreign key (channel_id, picked_up_agent_id) references agent_channel_grants (channel_id, agent_id),
    foreign key (channel_id, reply_message_id) references messages (channel_id, id),
    check ((picked_up_agent_id is null) = (picked_up_at is null)),
    check (reply_message_id is null or picked_up_agent_id is not null)
);

alter table channel_events
    drop constraint channel_events_kind_check,
    add check (kind in ('message.created', 'read.updated', 'handoff.updated'));
